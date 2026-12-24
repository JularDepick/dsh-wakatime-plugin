/*
 * 多 profile 共享队列的发送所有权租约
 * 作者: JularDepick
 *
 * 同一数据目录可能被多个 dsh profile 进程同时使用. 推送心跳前必须取得本租约,
 * 同一时刻只允许一个进程调用 WakaTime 写入接口, 避免多个进程把磁盘上同一批心跳各推一遍.
 * 租约以独立小文件记录 ownerId 与到期时刻, 读取/续写/抢占都经与存储同源的短文件锁保护:
 * - 无租约, 已过期或 ownerId 就是自己: 取得或续期;
 * - 其它进程持有且未过期: 返回 false, 由调用方本轮放弃推送;
 * - 持租约期间定时续期; 续期失败(被抢占/读不出)时失去所有权, 下一次 acquire 重新竞争;
 * - release 可重复释放后再竞争; close 用于插件卸载: 永久拒绝之后的 acquire,
 *   并等所有已排队的 acquire/续期/释放操作结束后再删除自己的租约文件,
 *   避免 whenIdle 超时后仍在途的 push 循环又取得新租约.
 */

import { mkdir, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  DELIVERY_LEASE_RENEW_MS,
  DELIVERY_LEASE_TTL_MS,
  STORAGE_LOCK_BACKOFF_MS,
  STORAGE_LOCK_RENEW_MS,
  STORAGE_LOCK_RETRIES,
  STORAGE_LOCK_TTL_MS,
} from '../constants'
import { readJsonFileState, withFileLock, writeFileAtomic } from './index'
import type { LockOptions } from './index'

/* 租约文件内容 */
export interface DeliveryLeaseRecord {
  /* 持有者标识(每个进程每次启动生成一个随机值) */
  ownerId: string
  /* 持有者进程号, 仅便于排查 */
  pid: number
  /* 到期时刻(Unix 毫秒): 超过后其它进程可抢占 */
  expiresAt: number
}

export interface DeliveryLeaseOptions {
  /* 租约文件路径(与数据文件同目录) */
  path: string
  /* 保护租约文件读写的短文件锁路径 */
  lockPath: string
  /* 持有者标识 */
  ownerId: string
  /* 租约有效期(毫秒), 缺省 DELIVERY_LEASE_TTL_MS */
  ttlMs?: number
  /* 续期间隔(毫秒), 缺省 DELIVERY_LEASE_RENEW_MS */
  renewMs?: number
}

/* 解析租约文件: 形状不合法视为无租约(可抢占) */
function parseLease(value: unknown): DeliveryLeaseRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.ownerId !== 'string' || record.ownerId === '') return null
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt) || record.expiresAt <= 0) return null
  return {
    ownerId: record.ownerId,
    pid: typeof record.pid === 'number' && Number.isFinite(record.pid) ? record.pid : 0,
    expiresAt: record.expiresAt,
  }
}

export class DeliveryLease {
  private readonly path: string
  private readonly lockPath: string
  private readonly ownerId: string
  private readonly ttlMs: number
  private readonly renewMs: number
  private readonly lockOptions: LockOptions
  private owned = false
  private timer: ReturnType<typeof setInterval> | undefined
  /* 所有租约文件操作(取得/续期/释放/关闭)串行化, 避免续期与释放交错把旧令牌写回 */
  private opChain: Promise<unknown> = Promise.resolve()
  /* close 之后永久失去取得租约的能力 */
  private closed = false

  constructor(options: DeliveryLeaseOptions) {
    this.path = options.path
    this.lockPath = options.lockPath
    this.ownerId = options.ownerId
    this.ttlMs = options.ttlMs ?? DELIVERY_LEASE_TTL_MS
    this.renewMs = options.renewMs ?? DELIVERY_LEASE_RENEW_MS
    this.lockOptions = {
      ttlMs: STORAGE_LOCK_TTL_MS,
      retries: STORAGE_LOCK_RETRIES,
      backoffMs: STORAGE_LOCK_BACKOFF_MS,
      renewMs: STORAGE_LOCK_RENEW_MS,
    }
  }

  /* 当前是否仍持有租约(仅内存标记, 实际续期结果以 acquire/续期任务为准) */
  isOwned(): boolean {
    return this.owned && !this.closed
  }

  /* 串行执行租约文件操作: 失败不阻塞后续操作 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(task, task)
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  /* 尝试取得或续期租约; 返回 false 表示其它进程正持有且未过期或租约已关闭 */
  async acquire(): Promise<boolean> {
    if (this.closed) return false
    return this.enqueue(async () => {
      if (this.closed) return false
      if (this.owned) {
        let extended = false
        try { extended = await this.extendOnce() } catch { extended = false }
        if (extended) return true
        this.markLost()
      }
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      const acquired = await withFileLock(this.lockPath, this.lockOptions, async () => {
        const file = await readJsonFileState(this.path)
        if (file.state === 'unreadable') return false
        const now = Date.now()
        const current = parseLease(file.value)
        if (current !== null && current.ownerId !== this.ownerId && current.expiresAt > now) return false
        const record: DeliveryLeaseRecord = { ownerId: this.ownerId, pid: process.pid, expiresAt: now + this.ttlMs }
        await writeFileAtomic(this.path, JSON.stringify(record))
        return true
      })
      if (!acquired) return false
      /* 写入期间若已 close: 不把它视为有效所有权, 由排队的 close 清理文件 */
      if (this.closed) return false
      this.owned = true
      this.startRenewal()
      return true
    })
  }

  /* 仅在租约仍属于自己时延长到期时刻; 别人已接手则返回 false 并失去所有权 */
  private async extendOnce(): Promise<boolean> {
    if (this.closed) return false
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return withFileLock(this.lockPath, this.lockOptions, async () => {
      const file = await readJsonFileState(this.path)
      if (file.state === 'unreadable') return false
      const current = parseLease(file.value)
      if (current === null || current.ownerId !== this.ownerId) return false
      const record: DeliveryLeaseRecord = { ownerId: this.ownerId, pid: process.pid, expiresAt: Date.now() + this.ttlMs }
      await writeFileAtomic(this.path, JSON.stringify(record))
      return true
    })
  }

  /* 定时续期: 续期也走串行队列, 失败(含被抢占)即停止并失去所有权 */
  private startRenewal(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.enqueue(async () => {
        if (!this.owned || this.closed) return
        try {
          const extended = await this.extendOnce()
          if (!extended) this.markLost()
        } catch {
          /* 一次续期异常不下结论; 下一次 acquire 前会再次续期/竞争, 过期后其它进程可接管 */
        }
      }).catch(() => {})
    }, this.renewMs)
    this.timer.unref?.()
  }

  private markLost(): void {
    this.owned = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /* 只有租约文件内容仍是自己时才删除; 由串行队列内部调用 */
  private async removeIfOwned(): Promise<void> {
    try {
      await withFileLock(this.lockPath, this.lockOptions, async () => {
        const file = await readJsonFileState(this.path)
        if (file.state !== 'ok') return
        const current = parseLease(file.value)
        if (current !== null && current.ownerId === this.ownerId) await unlink(this.path).catch(() => {})
      })
    } catch {
      /* 锁超时或目录已被删除: 租约到期后自然失效, 不阻塞卸载 */
    }
  }

  /* 释放租约(可再次竞争): 等已排队的续期/取得操作落定后再删除自己的租约文件 */
  async release(): Promise<void> {
    this.markLost()
    await this.enqueue(() => this.removeIfOwned())
  }

  /* 卸载关闭: 永久阻止后续 acquire, 并完成已排队操作后的释放, 防止在途 push 循环重新取得租约 */
  async close(): Promise<void> {
    this.closed = true
    this.markLost()
    await this.enqueue(() => this.removeIfOwned())
  }
}
