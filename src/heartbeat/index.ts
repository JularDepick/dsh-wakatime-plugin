/*
 * 心跳推送引擎实现
 * 作者: JularDepick
 *
 * 单队列推送模型:采集面把心跳追加到待发送队列尾部(不立即发送),
 * 推送轮(push)从队首取一批发送:
 * - 发送前剔除尚未到 retryAt 的条目(结果未知/响应异常后的退避条目), 其余按可得条目计算批量;
 * - 统一入队/回队入口 admitEntry 覆盖 queue 与 inFlightBatch: 同身份且在窗口内的心跳合并计数,
 *   不新增重复条目; 被合并掉旧键的条目通过 onRetire 登记跨进程墓碑;
 * - 推送成功: 结算实际发出的快照; 在途期间又并入的增量以剩余量延后到下一窗口重发;
 * - 可重试失败(429/5xx/网络): 整批回队, 逐条累计尝试次数; 结果未知(超时/响应丢失/5xx)
 *   先按连续未知次数计算延迟并写入条目 retryAt/unknownAt, 重发前等待退避到期;
 * - 载荷类终态失败(400/404/413/422):不重试,直接进失败列表并记录(413 批量超限先拆成单条);
 * - 凭证被拒(401/权限类 403)与 429:整批移到队尾轮转且不计尝试次数;
 * - bulk 响应形状异常/条数不匹配: 明确归类为 bulk-shape, 消耗尝试次数并有界退避, 耗尽进失败列表;
 * - 每次请求生成唯一 batchId, 日志与上报记录携带 batchId 与发送前重试次数;
 * - 未配置凭证:不算失败、不计尝试次数,整批移到队尾轮转并结束本轮;
 * - 多 profile 共享队列经 shared 钩子取得发送所有权并拉取其它进程的队列与墓碑.
 * 队列、失败列表与上报记录经 onPendingChange 通知调用方落盘(防抖).
 */

import { randomUUID } from 'node:crypto'
import {
  BULK_HEARTBEAT_LIMIT,
  BULK_RESPONSE_RETRY_DELAY_MS,
  BULK_RESPONSE_SUMMARY_LIMIT,
  FAILED_TASK_LIMIT,
  HEARTBEATS_BULK_PATH,
  HEARTBEATS_PATH,
  HEARTBEAT_MAX_RETRIES,
  HEARTBEAT_WINDOW_MS,
  PENDING_QUEUE_LIMIT,
  PUSH_BATCH_DIVISOR,
  PUSH_BATCH_THRESHOLD,
  CREDENTIAL_REJECT_LOG_INTERVAL_MS,
  PUSH_TASK_MAX_ATTEMPTS,
  PUSH_DRAIN_ROUNDS,
  PUSH_FAILURE_BREAKER_COOLDOWN_MS,
  PUSH_FAILURE_BREAKER_THRESHOLD,
  REPORT_LOG_LIMIT,
  IDLE_WAIT_MAX_ROUNDS,
  IDLE_WAIT_TIMEOUT_MS,
  UNKNOWN_RESULT_RETRY_BASE_MS,
  UNKNOWN_RESULT_RETRY_MAX_MS,
} from '../constants'
import { NotAuthenticatedError } from '../errors'
import type { AuthHeader, HttpClient } from '../http'
import { WakaTimeError } from '../http'
import { coalescePendingQueue, compressPendingQueue, mergeSameIdentity, trimReportLog } from './compress'
import { heartbeatMergeKeyOf, withinHeartbeatWindow } from './identity'
import type {
  FailedPushTask,
  Heartbeat,
  HeartbeatCategory,
  HeartbeatEngine,
  HeartbeatEntityType,
  PendingHeartbeatEntry,
  PendingHeartbeatState,
  ReportEntry,
  ReportErrorKind,
  TransmissionStatus,
} from './types'

/* 凭证提供者:每次上报前由调用方按端点用途解析出认证头;未配置凭证时抛 NotAuthenticatedError */
export type TokenProvider = () => Promise<AuthHeader>

/* 调试日志接口:与 ctx.logger 相容的最小面 */
export interface EngineLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string) => void
}

/* 共享队列视图:其它进程落盘的待发条目与墓碑键集合(键 -> 退役时刻) */
export interface SharedQueueView {
  queue: PendingHeartbeatEntry[]
  retired: Record<string, number>
}

/* 多 profile 发送协调钩子: pull 读取共享视图, acquire 取得或续期发送所有权, release 卸载释放 */
export interface SharedDeliveryHooks {
  pull(): Promise<SharedQueueView | null>
  acquire(): Promise<boolean>
  release(): Promise<void>
}

export interface HeartbeatEngineOptions {
  /* 是否启用上报;关闭时心跳直接丢弃 */
  enabled: boolean
  /* 是否携带 Token 用量字段 */
  includeTokens: boolean
  /* 是否携带提示词长度字段 */
  includePrompts: boolean
  logger?: EngineLogger
  /* 待发送状态变更回调(供落盘;调用方自行防抖) */
  onPendingChange?: (state: PendingHeartbeatState) => void
  /* 吸收共享合并视图后的待发送状态回调(调用方需同步对齐内存与基线, 避免把磁盘已计入的计数再次当增量叠加) */
  onSharedAdopted?: (state: PendingHeartbeatState) => void
  /* 跨秒归并窗口(毫秒): 缺省 HEARTBEAT_WINDOW_MS, 回归脚本可覆写 */
  mergeWindowMs?: number
  /* 结果未知重发的基础等待与上限(毫秒): 缺省取全局常量, 回归脚本可覆写 */
  unknownRetryBaseMs?: number
  unknownRetryMaxMs?: number
  /* 多 profile 共享队列协调: 缺省为单进程内存队列 */
  shared?: SharedDeliveryHooks
  /* 旧键退役回调(送达/被窗口归并/被压缩掉): 供调用方写入跨进程墓碑 */
  onRetire?: (entries: PendingHeartbeatEntry[]) => void
  /* 失败任务退役回调(手动重试/超限淘汰): 供调用方按任务 id 写入删除墓碑, 防止旧快照把失败行插回 */
  onRetireFailed?: (ids: readonly string[]) => void
  /* 失败任务是否已被其它进程重试/淘汰(调用方从共享存储的失败任务墓碑读取): 陈旧视图不得再次重试 */
  isFailedTaskRetired?: (id: string) => boolean
  /* 自动上报是否仍开启: 关闭时(手动重试仍可推送)本轮结束后释放共享发送租约, 避免停用 owner 持续续期 */
  autoReportingEnabled?: () => boolean
}

/* 在途记录: entry 为实时条目(在途期间可继续并入同窗口增量), sent 为已冻结的实际发送快照 */
interface InFlightRecord {
  entry: PendingHeartbeatEntry
  sent: Heartbeat
}

/* 可累加的 AI 计数字段: 窗口归并时求和, 请求成功后按快照差值计算未发出的剩余量 */
const COUNTER_KEYS = ['ai_input_tokens', 'ai_output_tokens', 'ai_prompt_length', 'ai_line_changes', 'ai_cached_input_tokens'] as const

/* 心跳浅拷贝(字段全为原始值) */
function cloneHeartbeat(heartbeat: Heartbeat): Heartbeat {
  return { ...heartbeat }
}

/* 克隆待发条目并保留可选退避字段 */
function cloneEntry(entry: PendingHeartbeatEntry): PendingHeartbeatEntry {
  return { ...entry, heartbeat: cloneHeartbeat(entry.heartbeat) }
}

/* 计算在途条目相对已发送快照的未发送增量: 仅当至少一个计数正向增加时返回 hasDelta */
function remainderOf(live: Heartbeat, sent: Heartbeat): { hasDelta: boolean, heartbeat: Heartbeat } {
  const heartbeat = cloneHeartbeat(sent)
  let hasDelta = false
  for (const key of COUNTER_KEYS) {
    const delta = (live[key] ?? 0) - (sent[key] ?? 0)
    if (delta > 0) {
      heartbeat[key] = delta
      hasDelta = true
    } else {
      delete heartbeat[key]
    }
  }
  return { hasDelta, heartbeat }
}

/* 响应摘要截断: 原始响应过短时原样保留, 过长时截断并标注长度, 供异常日志/上报记录追溯 */
function summarizeResponse(response: unknown): string {
  let text: string
  try {
    text = typeof response === 'string' ? response : JSON.stringify(response) ?? String(response)
  } catch {
    text = String(response)
  }
  if (text.length <= BULK_RESPONSE_SUMMARY_LIMIT) return text
  return text.slice(0, BULK_RESPONSE_SUMMARY_LIMIT) + `...(total ${text.length} chars)`
}

/* 读取响应体/嵌套 data 中的 skip 文案(服务端 duplicate skip 的明确信号) */
function skipOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.skip === 'string' && record.skip.trim() !== '') return record.skip
  if (record.data !== undefined) return skipOf(record.data)
  return null
}

/* 将引擎错误归入稳定类别: 上报记录与界面据此本地化, 不依赖响应摘要中的任意文本 */
function reportErrorKind(error: unknown): ReportErrorKind {
  if (!(error instanceof WakaTimeError)) return 'unknown'
  if (error.kind === 'bulk-shape') return 'responseShape'
  if (isCredentialRejected(error)) return 'credential'
  if (error.status === 429) return 'rateLimit'
  if (isTerminalError(error)) return 'payload'
  if (/non-JSON|Network response lost/i.test(error.message)) return 'response'
  if (isUnknownResult(error) || error.status === 0 || error.status >= 500 || /network|timeout|fetch failed/i.test(error.message)) return 'network'
  return 'unknown'
}

export class HeartbeatEngineImpl implements HeartbeatEngine {
  private readonly http: HttpClient
  private readonly tokenProvider: TokenProvider
  /* 可变选项:Web 设置页写入后经 updateOptions 即时生效 */
  private options: HeartbeatEngineOptions
  /* 待发送队列(队首优先推送) */
  private queue: PendingHeartbeatEntry[] = []
  /* 失败任务(尝试次数耗尽,等待用户手动重试) */
  private failed: FailedPushTask[] = []
  /* 批次级上报记录(调试级,最近 REPORT_LOG_LIMIT 条) */
  private batches: ReportEntry[] = []
  /* 失败任务的记录行: 每条失败任务的唯一重试入口, 单独计数.
     若与批次记录共用一个上限, 记录被挤掉就等于把重试入口一起吃掉(界面无可操作入口) */
  private tasks: ReportEntry[] = []
  /* 推送轮重入保护:同一时刻只允许一轮推送 */
  private pushing = false
  /* 本轮排空是否已被凭证拒绝/限流中止: 交给下一轮定时器再试, 不在同一轮内立即重发 */
  private drainStopped = false
  /* 在途推送的完成信号(手动重试前等待它结算) */
  private inFlight: Promise<void> | undefined
  /* 在途批次记录: 仍算"未送达". 落盘时若当成已出队, 卸载落盘或进程被杀就会把没确认送达的心跳一起抹掉 */
  private inFlightBatch: InFlightRecord[] = []
  /* 上次"凭证被拒"记录时刻:凭证持续失效时按间隔节流, 避免刷满上报记录 */
  private lastRejectLoggedAt = 0
  /* 连续可重试失败轮数与熔断到期时刻(见 PUSH_FAILURE_BREAKER_*): 长时间外部故障时保护积压与尝试预算 */
  private retryableFailureStreak = 0
  private breakerOpenUntil = 0
  /* 连续结果未知次数: 用于指数退避延迟重发, 收到明确响应或成功即复位 */
  private unknownResultStreak = 0
  /* 最近一次推送成功的时刻:从未成功为 null, 状态接口据此区分"从没上报成功"与"暂时积压" */
  private lastSuccessAt: number | null = null
  /* 凭证被拒的运行态: 凭证一直无效时界面与工具面据此提示, 而不是只留一条节流日志 */
  private credentialRejected: { message: string; at: number; kind: ReportErrorKind } | null = null
  /* 批量载荷超限后改为逐条发送: 413 可能是"这一批太大", 不能整批判死 */
  private singleBatch = false
  /* 最近一次退役登记的时钟: 新条目的 enqueuedAt 严格晚于它, 防止同毫秒同键的新心跳被墓碑误过滤 */
  private retireClock = 0
  /* 共享磁盘队列冻结标记: 数据文件运行中变为高版本只读/待迁移时, 只跳过来自共享磁盘的旧队列, 本进程新心跳照常发送 */
  private sharedQueueBlocked = false

  constructor(http: HttpClient, tokenProvider: TokenProvider, options: HeartbeatEngineOptions) {
    this.http = http
    this.tokenProvider = tokenProvider
    this.options = options
  }

  /* 更新运行选项(enabled/字段裁剪),不替换 logger 与落盘回调 */
  updateOptions(patch: Partial<HeartbeatEngineOptions>): void {
    this.options = { ...this.options, ...patch }
  }

  /* 当前归并窗口(毫秒) */
  private get mergeWindowMs(): number {
    return this.options.mergeWindowMs ?? HEARTBEAT_WINDOW_MS
  }

  /* 当前窗口秒数(心跳时间为整数秒, 队列层按向上取整的秒窗口判定) */
  private get mergeWindowSeconds(): number {
    return Math.max(1, Math.ceil(this.mergeWindowMs / 1000))
  }

  /* 入队一条心跳: 与队列/在途批次中同身份且在窗口内的条目合并计数, 否则追加到队尾并按上限压缩.
     options.notBefore 为最早可发送时刻: 聚合窗口内先让心跳落队持久化(崩溃可恢复), 到期前 takeBatch 跳过 */
  enqueue(heartbeat: Heartbeat, options?: { notBefore?: number }): void {
    if (!this.options.enabled) return
    const entry: PendingHeartbeatEntry = { heartbeat: this.prepare(heartbeat), enqueuedAt: this.nextEnqueueAt(), attempts: 0 }
    if (options?.notBefore !== undefined && Number.isFinite(options.notBefore)) entry.retryAt = options.notBefore
    this.admitEntry(entry)
  }

  /* 统一入队入口: 覆盖普通入队、失败回队、轮转、手动重试与共享队列吸收.
     先查在途批次(命中则并入已发送记录的实时条目, 不新增重复项), 再查等待队列(同身份且窗口内即合并);
     被合并掉旧键的条目通知 onRetire 写跨进程墓碑; resetAttempts 仅由手动重试使用,
     合并后显式清零预算与退避(普通并入取较大 attempts, 不会清掉正在重试的预算) */
  private admitEntry(input: PendingHeartbeatEntry, resetAttempts = false): void {
    const entry = cloneEntry(input)
    if (resetAttempts) {
      entry.attempts = 0
      delete entry.retryAt
      delete entry.unknownAt
      /* 无条件写入重置标记(包含未命中任何条目的新条目): 落盘合并与窗口归并据此采用内存侧的新预算与退避 */
      entry.resetAt = Math.max(Date.now(), (entry.resetAt ?? 0) + 1)
    }
    const inFlightIndex = this.findInFlightMergeIndex(entry)
    if (inFlightIndex >= 0) {
      const record = this.inFlightBatch[inFlightIndex]
      if (record !== undefined) {
        const before = record.entry
        record.entry = mergeSameIdentity(before, entry)
        this.retireAbsorbed([before, entry], record.entry)
      }
      this.notifyPending()
      return
    }
    const queueIndex = this.findQueueMergeIndex(entry)
    if (queueIndex >= 0) {
      const existing = this.queue[queueIndex]
      if (existing !== undefined) {
        const merged = mergeSameIdentity(existing, entry)
        this.queue[queueIndex] = merged
        this.retireAbsorbed([existing, entry], merged)
      }
    } else {
      this.queue.push(entry)
    }
    this.compressIfNeeded()
    this.notifyPending()
  }

  /* 在 queue 中找同身份且落入同一窗口的条目: 队列轮转后不一定按时间有序, 必须全表扫描 */
  private findQueueMergeIndex(entry: PendingHeartbeatEntry): number {
    for (let index = 0; index < this.queue.length; index += 1) {
      const candidate = this.queue[index]
      if (candidate !== undefined && withinHeartbeatWindow(candidate, entry, this.mergeWindowMs)) return index
    }
    return -1
  }

  /* 在在途批次中找同身份且落入同一窗口的记录 */
  private findInFlightMergeIndex(entry: PendingHeartbeatEntry): number {
    for (let index = 0; index < this.inFlightBatch.length; index += 1) {
      const record = this.inFlightBatch[index]
      if (record !== undefined && withinHeartbeatWindow(record.entry, entry, this.mergeWindowMs)) return index
    }
    return -1
  }

  /* 若合并后某些输入条目的键从队列消失, 通知墓碑登记(同一键仍保留不登记) */
  private retireAbsorbed(inputs: readonly PendingHeartbeatEntry[], merged: PendingHeartbeatEntry): void {
    const keptKey = heartbeatMergeKeyOf(merged)
    const seen = new Set<string>()
    const retired: PendingHeartbeatEntry[] = []
    for (const item of inputs) {
      const key = heartbeatMergeKeyOf(item)
      if (key === keptKey || seen.has(key)) continue
      seen.add(key)
      retired.push(cloneEntry(item))
    }
    this.emitRetire(retired)
  }

  /* 新条目入队时间: 严格晚于最近退役时刻, 保证同毫秒同键的后继心跳不会被墓碑当作旧副本 */
  private nextEnqueueAt(): number {
    return Math.max(Date.now(), this.retireClock + 1)
  }

  /* 登记退役墓碑并推进本地退役时钟 */
  private emitRetire(entries: readonly PendingHeartbeatEntry[]): void {
    if (entries.length === 0) return
    this.options.onRetire?.(entries as PendingHeartbeatEntry[])
    let clock = Date.now()
    /* 墓碑必须覆盖被退役条目自身的入队时刻: 入队时间可能因 retireClock 前进而略晚于当前时钟 */
    for (const entry of entries) {
      if (Number.isFinite(entry.enqueuedAt)) clock = Math.max(clock, entry.enqueuedAt)
    }
    this.retireClock = Math.max(this.retireClock, clock)
  }

  /* 登记失败任务删除墓碑并通知调用方持久化 */
  private emitRetireFailed(ids: readonly string[]): void {
    if (ids.length === 0) return
    this.options.onRetireFailed?.(ids)
  }

  /* 推送一轮: 取得(或确认)发送所有权, 拉取共享视图后取队首可发的一批发送并结算结果;
     返回是否真的发起了一轮:重入保护、开关关闭、无发送所有权或无可发条目都返回 false */
  async push(): Promise<boolean> {
    if (!this.options.enabled) return false
    if (this.pushing) return false
    /* 熔断期间不发起推送: 积压留在队列且不消耗尝试次数, 冷却到期后放一轮探测 */
    if (Date.now() < this.breakerOpenUntil) return false
    const task = this.runPush()
    this.pushing = true
    this.inFlight = task.then(() => undefined, () => undefined)
    try {
      return await task
    } finally {
      this.pushing = false
      this.inFlight = undefined
    }
  }

  /* push 的实际执行体: 共享协调 + 多批排空循环 */
  private async runPush(): Promise<boolean> {
    this.drainStopped = false
    const shared = this.options.shared
    try {
      if (shared !== undefined) {
        try {
          /* 先拉取一次共享视图: 非 owner 也借此清掉已被其它进程送达的条目并吸收他人新增项 */
          await this.syncShared()
          if (!(await shared.acquire())) return false
          /* 取得所有权后再同步一次: 避免在获取期间旧 owner 刚结算的条目被漏掉 */
          await this.syncShared()
        } catch (error) {
          this.log('warn', `[wakatime] shared queue coordination failed, push skipped this round: ${String(error)}`)
          return false
        }
      }
      /* 积压高时在同一轮里连续发多批: 每批仍受 bulk 条数上限约束,
         把排水量抬到与长 PTC 会话的生成速率同量级, 避免队列长期贴着上限被压缩 */
      let started = false
      for (let round = 0; round < PUSH_DRAIN_ROUNDS; round += 1) {
        if (this.drainStopped) break
        if (!this.options.enabled) break
        if (Date.now() < this.breakerOpenUntil) break
        if (shared !== undefined) {
          let owned = false
          try { owned = await shared.acquire() } catch { owned = false }
          if (!owned) break
          /* 每批发出前重新核对共享视图: 数据文件若运行中变为高版本只读, 立即冻结旧共享队列 */
          try { await this.syncShared() } catch { /* 下一次轮询再核对, 本轮沿用上一次冻结状态 */ }
        }
        const next = this.batchSize()
        if (next === 0) break
        started = true
        await this.deliverBatch(next)
      }
      return started
    } finally {
      /* 自动上报已关闭时本轮(关闭前已在途或手动重试)结束后交还租约: 否则停用 owner 仍会一直续期阻塞其它 profile */
      if (shared !== undefined && this.options.autoReportingEnabled !== undefined && !this.options.autoReportingEnabled()) {
        try { await shared.release() } catch (error) { this.log('warn', `[wakatime] failed to release shared delivery ownership: ${String(error)}`) }
      }
    }
  }

  /* 从共享存储拉取视图并吸收. view 为 null 表示磁盘队列当前不可信(高版本只读/待迁移等):
     冻结来自共享磁盘的旧队列, 但不影响本进程新产生的心跳继续上报 */
  private async syncShared(): Promise<void> {
    const shared = this.options.shared
    if (shared === undefined) return
    const view = await shared.pull()
    if (view === null) {
      this.sharedQueueBlocked = true
      return
    }
    this.sharedQueueBlocked = false
    for (const stamp of Object.values(view.retired)) {
      if (typeof stamp === 'number' && Number.isFinite(stamp)) this.retireClock = Math.max(this.retireClock, stamp)
    }
    this.adoptShared(view)
  }

  /* 吸收共享视图: view.queue 已由 store 合并磁盘值与本进程未落盘增量(按相同 key),
     是整个共享队列的权威视图. 直接以它为基础按共用的跨秒窗口整体归并, 替换本进程队列,
     不再对视图中已包含的条目做第二次按 key 合并(避免同窗口异秒条目被重复处理、覆盖或误登记墓碑).
     被窗口归并掉旧键与视图中墓碑键对应的条目不再保留; 归并产生的新新旧键交 onRetire 登记.
     即使队列无变化也要通知 onSharedAdopted 对齐基线, 基线由 LocalStore 取磁盘视图计算 */
  private adoptShared(view: SharedQueueView): void {
    /* 墓碑只过滤退役时刻之前入队的旧副本: 同键同秒的新心跳(enqueuedAt 严格晚于退役时刻)必须保留 */
    const isRetired = (entry: PendingHeartbeatEntry): boolean => {
      const stamp = view.retired[heartbeatMergeKeyOf(entry)]
      return typeof stamp === 'number' && entry.enqueuedAt <= stamp
    }
    const fresh = view.queue
      .filter((entry) => !isRetired(entry))
      .map((entry) => ({ ...cloneEntry(entry), origin: 'shared' as const }))
    const coalesced = coalescePendingQueue(fresh, this.mergeWindowMs)
    this.queue = coalesced.queue
    this.emitRetire(coalesced.retired.map((entry) => cloneEntry(entry)))
    this.compressIfNeeded()
    /* 吸收的是共享合并结果: 通知调用方把基线对齐到实际磁盘队列, 保留本进程尚未落盘的增量 */
    const notify = this.options.onSharedAdopted ?? this.options.onPendingChange
    notify?.(this.pendingState())
  }

  /* 等待在途推送结束:手动重试在推送进行中时先等这一轮结算, 再发起下一轮;
     上限轮次保证连续推送时不会把请求无限期挂住;返回结算后是否真的空闲 */
  async whenIdle(): Promise<boolean> {
    const deadline = Date.now() + IDLE_WAIT_TIMEOUT_MS
    for (let round = 0; round < IDLE_WAIT_MAX_ROUNDS; round += 1) {
      const task = this.inFlight
      if (task === undefined) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await Promise.race([task.catch(() => {}), delay(remaining)])
    }
    return this.inFlight === undefined
  }

  /* 从队首取一批可立即发送的条目(跳过 retryAt 未到期的退避条目, 保持其余相对顺序) */
  private takeBatch(size: number): PendingHeartbeatEntry[] {
    const now = Date.now()
    const picked: PendingHeartbeatEntry[] = []
    const rest: PendingHeartbeatEntry[] = []
    for (const entry of this.queue) {
      const frozen = this.sharedQueueBlocked && entry.origin === 'shared'
      if (!frozen && picked.length < size && (entry.retryAt ?? 0) <= now) picked.push(entry)
      else rest.push(entry)
    }
    this.queue = rest
    return picked
  }

  /* 结算一批推送:拿出发送快照, 再按逐条结果分类; 在途集合在请求返回后立即清空, 后续回队走统一入口 */
  private async deliverBatch(size: number): Promise<void> {
    const batch = this.takeBatch(size)
    if (batch.length === 0) return
    const batchId = randomUUID()
    /* retryCount 为发送前已实际发送过的次数(此前重试次数), 不是仅计入预算的 attempts */
    const retryCount = batch.reduce((max, entry) => Math.max(max, entry.sendCount ?? 0), 0)
    const records: InFlightRecord[] = batch.map((entry) => {
      entry.sendCount = (entry.sendCount ?? 0) + 1
      return { entry, sent: cloneHeartbeat(entry.heartbeat) }
    })
    this.inFlightBatch = records
    /* 在途条目立即通知落盘: pendingState 会为其补 retryAt/unknownAt,
       防抖落盘或进程被杀后重启不会把可能已送达的批次立即重发 */
    this.notifyPending()
    let results: (WakaTimeError | undefined)[] | undefined
    let thrown: unknown
    try {
      results = await this.deliver(records.map((record) => cloneHeartbeat(record.sent)), batchId)
    } catch (error) {
      thrown = error
    } finally {
      /* 请求已返回: 在途记录不再标记为在途, 接下来统一处理成功剩余量与失败回队 */
      this.inFlightBatch = []
    }
    try {
      if (thrown !== undefined) this.settleBatchFailure(records, thrown, batchId, retryCount)
      else this.settleBatchResults(records, results ?? records.map(() => undefined), batchId, retryCount)
    } finally {
      this.compressIfNeeded()
      this.notifyPending()
    }
  }

  /* 逐条结果结算: 成功条目登记墓碑, 若在途期间又并入增量则把剩余量延后到下一窗口重发 */
  private settleBatchResults(records: InFlightRecord[], results: readonly (WakaTimeError | undefined)[], batchId: string, retryCount: number): void {
    const delivered: InFlightRecord[] = []
    const failures: { record: InFlightRecord, error: WakaTimeError }[] = []
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      if (record === undefined) continue
      const error = results[index]
      if (error === undefined) delivered.push(record)
      else failures.push({ record, error })
    }
    /* 成功条目: 登记退役墓碑; 请求快照之后并入的增量作为下一窗口的独立心跳重新排队 */
    if (delivered.length > 0) {
      const retired = delivered.map((record) => ({
        heartbeat: cloneHeartbeat(record.sent),
        enqueuedAt: record.entry.enqueuedAt,
        attempts: record.entry.attempts,
      }))
      this.emitRetire(retired)
      for (const record of delivered) {
        const remainder = remainderOf(record.entry.heartbeat, record.sent)
        if (!remainder.hasDelta) continue
        const nextTime = record.sent.time + this.mergeWindowSeconds
        const next: PendingHeartbeatEntry = {
          heartbeat: { ...remainder.heartbeat, time: nextTime },
          enqueuedAt: this.nextEnqueueAt(),
          attempts: record.entry.attempts,
          ...(record.entry.sendCount === undefined ? {} : { sendCount: record.entry.sendCount }),
          /* 延后到下一窗口边界再发, 避免与刚送达的同时间心跳重复 */
          retryAt: nextTime * 1000,
        }
        /* 直接放入 queue 并走压缩窗口归并: 不能经 admit 命中已清空的在途集合 */
        const index = this.findQueueMergeIndex(next)
        if (index >= 0) {
          const existing = this.queue[index]
          if (existing !== undefined) {
            const merged = mergeSameIdentity(existing, next)
            this.queue[index] = merged
            this.retireAbsorbed([existing, next], merged)
          }
        } else {
          this.queue.push(next)
        }
      }
    }
    if (failures.length === 0 && delivered.length > 0) {
      this.singleBatch = false
      /* 全部送达才说明凭证可用: 下一次被拒重新记一条 */
      this.lastRejectLoggedAt = 0
      this.credentialRejected = null
      this.lastSuccessAt = Date.now()
      this.notePushSuccess()
      this.appendBatchReport({ kind: 'batch', count: delivered.length, ok: true, batchId, retryCount, ...detailOf(delivered.map((record) => record.entry)) })
      this.log('info', `[wakatime] pushed ${delivered.length} heartbeats batch=${batchId} retry=${retryCount}`)
      return
    }
    if (delivered.length > 0) {
      this.lastSuccessAt = Date.now()
      this.notePushSuccess()
    }
    /* 部分成功或全部失败: 逐条分类. 401/权限类 403 与 429 与整批被拒同等待遇 */
    const rejected = failures.filter((item) => isCredentialRejected(item.error))
    const rateLimited = failures.filter((item) => !isCredentialRejected(item.error) && isRateLimited(item.error))
    const shapeFailures = failures.filter((item) => !isCredentialRejected(item.error) && !isRateLimited(item.error) && isBulkShapeError(item.error))
    const retryable = failures.filter((item) => !isCredentialRejected(item.error) && !isRateLimited(item.error) && !isBulkShapeError(item.error))
    const now = Date.now()
    let unknownDelay: number | undefined
    const unknownDelayOnce = (): number => {
      if (unknownDelay === undefined) unknownDelay = this.nextUnknownRetryDelay()
      return unknownDelay
    }
    if (rejected.length === 0) {
      this.lastRejectLoggedAt = 0
      this.credentialRejected = null
    }
    /* 形状异常: 明确分类, 消耗尝试次数并延迟退避; 达到上限进入失败列表等待手动重试 */
    for (const { record, error } of shapeFailures) {
      const attempts = record.entry.attempts + 1
      if (attempts >= PUSH_TASK_MAX_ATTEMPTS) {
        this.appendFailedTask({ ...record.entry, attempts }, error.message, { batchId, retryCount, errorKind: 'responseShape' })
      } else {
        this.admitEntry({ ...record.entry, attempts, retryAt: now + BULK_RESPONSE_RETRY_DELAY_MS })
      }
    }
    /* 普通可重试失败: 终态/耗尽进失败列表, 其余回队; 结果未知的条目写入延迟与未知时刻 */
    let hasKnownFailure = false
    for (const { record, error } of retryable) {
      const unknown = isUnknownResult(error)
      if (!unknown) hasKnownFailure = true
      const attempts = this.suppressesAttempt(error) ? record.entry.attempts : record.entry.attempts + 1
      if (isTerminalError(error) || attempts >= PUSH_TASK_MAX_ATTEMPTS) {
        this.appendFailedTask({ ...record.entry, attempts }, error.message, { batchId, retryCount, errorKind: reportErrorKind(error) })
      } else {
        const next: PendingHeartbeatEntry = { ...record.entry, attempts }
        if (unknown) {
          next.retryAt = now + unknownDelayOnce()
          next.unknownAt = now
        } else {
          delete next.retryAt
          delete next.unknownAt
        }
        this.admitEntry(next)
      }
    }
    if (hasKnownFailure) this.unknownResultStreak = 0
    if (rateLimited.length > 0) {
      this.admitEntries(rateLimited.map((item) => {
        const next = cloneEntry(item.record.entry)
        delete next.retryAt
        delete next.unknownAt
        return next
      }))
      /* 限流: 本轮不再继续排空立即重发, 留待下一轮定时器再试 */
      this.drainStopped = true
      if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
        this.lastRejectLoggedAt = now
        this.appendBatchReport({ kind: 'batch', count: rateLimited.length, ok: false, error: 'rate limited', batchId, retryCount, errorKind: 'rateLimit', ...detailOf(rateLimited.map((item) => item.record.entry)) })
        this.log('warn', `[wakatime] rate limited for ${rateLimited.length} heartbeat(s), kept in queue; batch=${batchId} retry=${retryCount}`)
      }
    }
    if (rejected.length > 0) {
      this.admitEntries(rejected.map((item) => item.record.entry))
      /* 凭证被拒: 本轮不再继续排空, 避免同一批无效凭证在单轮内被连发 */
      this.drainStopped = true
      const message = rejected[0]?.error.message ?? 'credential rejected'
      this.credentialRejected = { message, at: now, kind: reportErrorKind(rejected[0]?.error) }
      if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
        this.lastRejectLoggedAt = now
        this.appendBatchReport({ kind: 'batch', count: rejected.length, ok: false, error: message, batchId, retryCount, errorKind: 'credential', ...detailOf(rejected.map((item) => item.record.entry)) })
      }
      this.log('warn', `[wakatime] credential rejected for ${rejected.length} heartbeat(s), kept in queue: ${message}; batch=${batchId} retry=${retryCount}`)
    }
    if (shapeFailures.length > 0) {
      const reason = shapeFailures[0]?.error.message ?? 'bulk response shape error'
      this.appendBatchReport({ kind: 'batch', count: shapeFailures.length, ok: false, error: reason, batchId, retryCount, errorKind: 'responseShape', ...detailOf(shapeFailures.map((item) => item.record.entry)) })
      this.log('warn', `[wakatime] bulk response anomaly for ${shapeFailures.length} heartbeat(s) batch=${batchId} retry=${retryCount}: ${reason}`)
    }
    if (retryable.length > 0) {
      const reason = retryable[0]?.error.message ?? 'unknown'
      const unknownCount = retryable.filter((item) => isUnknownResult(item.error)).length
      const suffix = unknownCount > 0 ? ` outcome=unknown(${unknownCount}) delayed` : ''
      this.appendBatchReport({ kind: 'batch', count: retryable.length, ok: false, error: reason, batchId, retryCount, errorKind: reportErrorKind(retryable[0]?.error), ...detailOf(retryable.map((item) => item.record.entry)) })
      /* 部分成功说明链路是通的, 不计熔断; 整批都是终态载荷错误(400/404/413/422)时是服务端明确拒绝,
         不是外部故障, 只有至少一项真正可重试失败才累计熔断 */
      if (retryable.length === records.length && retryable.some((item) => !isTerminalError(item.error))) this.noteRetryableFailure()
      this.log('warn', `[wakatime] push partially failed: ${retryable.length}/${records.length} heartbeats rejected: ${reason}; batch=${batchId} retry=${retryCount}${suffix}`)
    }
  }

  /* 整批级失败(请求抛错)结算: 与逐条分类共用同一套分类与统一回队入口 */
  private settleBatchFailure(records: InFlightRecord[], error: unknown, batchId: string, retryCount: number): void {
    if (error instanceof NotAuthenticatedError) {
      this.admitEntries(records.map((record) => record.entry))
      /* 未配置可用凭证: 本轮不再继续排空重试 */
      this.drainStopped = true
      const now = Date.now()
      if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
        this.lastRejectLoggedAt = now
        this.log('warn', `[wakatime] credential slots incomplete or unusable, heartbeats stay queued; batch=${batchId} retry=${retryCount}`)
      }
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    /* 批量载荷超限(413): 可能只是这一批太大, 不整批判死; 下轮改逐条发送, 单条仍 413 才按终态进失败列表 */
    if (error instanceof WakaTimeError && error.status === 413 && records.length > 1) {
      this.singleBatch = true
      this.admitEntries(records.map((record) => record.entry))
      this.log('warn', `[wakatime] batch payload too large (${records.length} heartbeats), retrying one by one; batch=${batchId} retry=${retryCount}`)
      return
    }
    const now = Date.now()
    /* 429 限流不是心跳本身的问题: 整批轮转且不计尝试次数 */
    if (error instanceof WakaTimeError && error.status === 429) {
      this.admitEntries(records.map((record) => record.entry))
      this.drainStopped = true
      if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
        this.lastRejectLoggedAt = now
        this.appendBatchReport({ kind: 'batch', count: records.length, ok: false, error: message, batchId, retryCount, errorKind: 'rateLimit', ...detailOf(records.map((record) => record.entry)) })
        this.log('warn', `[wakatime] rate limited by the server, heartbeats stay queued: ${message}; batch=${batchId} retry=${retryCount}`)
      }
      return
    }
    if (isCredentialRejected(error)) {
      this.admitEntries(records.map((record) => record.entry))
      this.drainStopped = true
      this.credentialRejected = { message, at: now, kind: reportErrorKind(error) }
      if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
        this.lastRejectLoggedAt = now
        this.appendBatchReport({ kind: 'batch', count: records.length, ok: false, error: message, batchId, retryCount, errorKind: 'credential', ...detailOf(records.map((record) => record.entry)) })
      }
      this.log('warn', `[wakatime] credential rejected, heartbeat kept in queue: ${message}; batch=${batchId} retry=${retryCount}`)
      return
    }
    const terminal = isTerminalError(error)
    const unknown = isUnknownResult(error)
    const delayMs = unknown ? this.nextUnknownRetryDelay() : 0
    for (const record of records) {
      const attempts = this.suppressesAttempt(error) ? record.entry.attempts : record.entry.attempts + 1
      if (terminal || attempts >= PUSH_TASK_MAX_ATTEMPTS) {
        this.appendFailedTask({ ...record.entry, attempts }, message, { batchId, retryCount, errorKind: reportErrorKind(error) })
      } else {
        const next: PendingHeartbeatEntry = { ...record.entry, attempts }
        if (unknown) {
          next.retryAt = now + delayMs
          next.unknownAt = now
        } else {
          delete next.retryAt
          delete next.unknownAt
        }
        this.admitEntry(next)
      }
    }
    if (!unknown) this.unknownResultStreak = 0
    this.appendBatchReport({ kind: 'batch', count: records.length, ok: false, error: message, batchId, retryCount, errorKind: reportErrorKind(error), ...detailOf(records.map((record) => record.entry)) })
    this.log('warn', `[wakatime] push failed (${terminal ? 'terminal' : unknown ? 'outcome unknown, delayed' : 'retryable'}): ${message}; batch=${batchId} retry=${retryCount}`)
    if (!terminal) this.noteRetryableFailure()
  }

  /* 批量回队: 统一走 admitEntry, 每个条目独立参与窗口归并 */
  private admitEntries(entries: readonly PendingHeartbeatEntry[]): void {
    for (const entry of entries) this.admitEntry(entry)
  }

  /* 结果未知的指数退避(毫秒): 首次为基础等待, 连续未知逐次翻倍, 封顶上限 */
  private nextUnknownRetryDelay(): number {
    const base = this.options.unknownRetryBaseMs ?? UNKNOWN_RESULT_RETRY_BASE_MS
    const max = this.options.unknownRetryMaxMs ?? UNKNOWN_RESULT_RETRY_MAX_MS
    const factor = 2 ** Math.min(this.unknownResultStreak, 8)
    this.unknownResultStreak += 1
    return Math.min(max, base * factor)
  }

  /* 是否冻结单条尝试预算: 网络异常, 5xx, 超时, 响应丢失, 2xx 非 JSON 等结果未知失败一律不消耗次数,
     与是否已熔断无关 —— 熔断阈值是整批失败轮数, 小积压往往在熔断置位前就把单条预算烧完, 等不到保护.
     403/429 这类与外部故障无关的逐条拒绝照常累计, 否则它们会永远轮转,
     既不给用户可点的失败行, 队列也会一路涨到上限后被压缩; bulk-shape 单独核销尝试次数 */
  private suppressesAttempt(error: unknown): boolean {
    if (!(error instanceof WakaTimeError)) return false
    if (error.kind === 'bulk-shape') return false
    return error.uncertain || error.kind === 'unknown' || error.status === 0 || error.status >= 500
  }

  /* 记一次可重试失败: 连续达到阈值即熔断一段时间, 期间 push() 不发起请求 */
  private noteRetryableFailure(): void {
    this.retryableFailureStreak += 1
    if (this.retryableFailureStreak < PUSH_FAILURE_BREAKER_THRESHOLD) return
    this.breakerOpenUntil = Date.now() + PUSH_FAILURE_BREAKER_COOLDOWN_MS
    this.retryableFailureStreak = 0
    this.log('warn', `[wakatime] push keeps failing, pausing for ${Math.round(PUSH_FAILURE_BREAKER_COOLDOWN_MS / 1000)}s; heartbeats stay queued`)
  }

  /* 成功送达后复位熔断与未知退避: 链路已恢复, 之前的连续失败计数不再有意义 */
  private notePushSuccess(): void {
    this.retryableFailureStreak = 0
    this.breakerOpenUntil = 0
    this.unknownResultStreak = 0
  }

  /* 手动重试一条失败任务:移回队尾并重置尝试次数,原失败记录标记为已重试 */
  retryFailedTask(id: string): boolean {
    const index = this.failed.findIndex((task) => task.id === id)
    if (index < 0) return false
    const [task] = this.failed.splice(index, 1)
    if (!task) return false
    /* 其它进程已重试/淘汰过该任务: 只清理本进程的陈旧失败行, 不再重复入队 */
    if (this.options.isFailedTaskRetired?.(id) === true) {
      this.emitRetireFailed([id])
      for (const entry of this.tasks) {
        if (entry.taskId === id && entry.state === 'failed') entry.state = 'retried'
      }
      this.log('warn', `[wakatime] failed task ${id} was already retried or retired elsewhere; stale copy dropped`)
      this.notifyPending()
      return false
    }
    /* 失败任务离开失败列表(已重试): 登记任务 id 删除墓碑, 旧 profile 的失败快照不能把它插回 */
    this.emitRetireFailed([task.id])
    this.admitEntry({ heartbeat: task.heartbeat, enqueuedAt: this.nextEnqueueAt(), attempts: 0 }, true)
    for (const entry of this.tasks) {
      if (entry.taskId === id && entry.state === 'failed') entry.state = 'retried'
    }
    /* 上报总开关关闭时这条会一直留在队列里: 明确说明, 免得用户以为重试失败 */
    if (!this.options.enabled) this.log('warn', '[wakatime] reporting is disabled, the retried task stays queued until it is enabled')
    this.log('info', `[wakatime] failed task ${id} requeued for retry`)
    this.notifyPending()
    return true
  }

  /* 载入待发送状态并与当前队列合并(启动时用;不丢弃启动瞬间已入队的心跳).
     状态条目与本进程内存条目合并后按身份做跨秒窗口归并(计数相加、身份取较早),
     被并掉的旧键交 onRetire 登记墓碑; 失败列表与记录按 id 去重 */
  restorePending(state: PendingHeartbeatState): void {
    /* 从磁盘状态恢复的条目标记为 shared: 运行中数据文件变为高版本只读时可被冻结; 本进程内存条目保持原标记 */
    const combined = [...state.queue.map((entry) => ({ ...cloneEntry(entry), origin: 'shared' as const })), ...this.queue]
    const coalesced = coalescePendingQueue(combined, this.mergeWindowMs)
    this.queue = coalesced.queue
    this.emitRetire(coalesced.retired.map(cloneEntry))
    const failedIds = new Set(this.failed.map((task) => task.id))
    const restoredFailed = state.failed.filter((task) => !failedIds.has(task.id))
    const batchIds = new Set(this.batches.map((entry) => entry.id))
    const taskIds = new Set(this.tasks.map((entry) => entry.id))
    const restoredBatches = state.report.filter((entry) => entry.kind !== 'task' && !batchIds.has(entry.id))
    const restoredTasks = state.report.filter((entry) => entry.kind === 'task' && !taskIds.has(entry.id))
    const failedAll = [...restoredFailed.map((task) => ({ ...task })), ...this.failed]
    const batchesAll = [...restoredBatches.map((entry) => ({ ...entry })), ...this.batches]
    const tasksAll = [...restoredTasks.map((entry) => ({ ...entry })), ...this.tasks]
    this.failed = failedAll.slice(-FAILED_TASK_LIMIT)
    this.batches = batchesAll.slice(-REPORT_LOG_LIMIT)
    this.tasks = tasksAll.slice(-FAILED_TASK_LIMIT)
    if (failedAll.length > this.failed.length) {
      const dropped = failedAll.slice(0, failedAll.length - this.failed.length)
      this.emitRetireFailed(dropped.map((task) => task.id))
      this.log('warn', `[wakatime] restored failed tasks over limit, dropped ${dropped.length}`)
    }
    if (batchesAll.length > this.batches.length) this.log('warn', `[wakatime] restored batch reports over limit, dropped ${batchesAll.length - this.batches.length}`)
    if (tasksAll.length > this.tasks.length) this.log('warn', `[wakatime] restored task reports over limit, dropped ${tasksAll.length - this.tasks.length}`)
    this.compressIfNeeded()
    this.notifyPending()
  }

  /* 清空"凭证被拒"运行态: 凭证变更后由装配处调用, 让界面不必等到下一次成功推送才恢复 */
  resetTransmissionState(): void {
    this.credentialRejected = null
    this.lastRejectLoggedAt = 0
  }

  /* 推送运行态: 供状态接口与工具面展示, 不参与落盘 */
  transmissionStatus(): TransmissionStatus {
    return {
      queued: this.queue.length + this.inFlightBatch.length,
      failed: this.failed.length,
      lastSuccessAt: this.lastSuccessAt,
      rejected: this.credentialRejected === null ? null : { ...this.credentialRejected },
    }
  }

  /* 当前待发送状态快照(供落盘;返回副本)
     在途批次仍算"未送达": 落盘时标记 unknownAt 与 retryAt, 进程被杀后重启也不会立即重发,
     而是等到退避到期; 已确认结算的条目不在在途集合中 */
  pendingState(): PendingHeartbeatState {
    const now = Date.now()
    const unknownDelay = this.options.unknownRetryBaseMs ?? UNKNOWN_RESULT_RETRY_BASE_MS
    const inFlight = this.inFlightBatch.map((record) => {
      const entry: PendingHeartbeatEntry = {
        ...cloneEntry(record.entry),
        retryAt: Math.max(record.entry.retryAt ?? 0, now + unknownDelay),
        unknownAt: Math.max(record.entry.unknownAt ?? 0, now),
      }
      return entry
    })
    const queue = inFlight.length === 0 ? this.queue : [...inFlight, ...this.queue]
    return {
      queue: queue.map(cloneEntry),
      failed: this.failed.map((task) => ({ ...task })),
      report: this.reportLog().map((entry) => ({ ...entry })),
    }
  }

  /* 上报记录(追加顺序,由前端按时间倒序展示):批次行与任务行合并视图. */
  reportLog(): readonly ReportEntry[] {
    return [...this.tasks, ...this.batches]
  }

  /* 本批推送条数: 只数已到 retryAt 的可发条目; 不足阈值时逐条, 达到阈值后按积压 ÷ 除数(受 bulk 上限截断) */
  private batchSize(): number {
    const now = Date.now()
    let backlog = 0
    for (const entry of this.queue) {
      if (this.sharedQueueBlocked && entry.origin === 'shared') continue
      if ((entry.retryAt ?? 0) <= now) backlog += 1
    }
    if (backlog === 0) return 0
    if (this.singleBatch) return 1
    if (backlog < PUSH_BATCH_THRESHOLD) return 1
    return Math.max(1, Math.min(BULK_HEARTBEAT_LIMIT, Math.floor(backlog / PUSH_BATCH_DIVISOR)))
  }

  /* 队列超限时做一次相邻两条合并压缩(保留较早那条 + AI 计数相加); 被并掉的键登记墓碑 */
  private compressIfNeeded(): void {
    if (this.queue.length <= PENDING_QUEUE_LIMIT) return
    const before = this.queue.map(cloneEntry)
    const result = compressPendingQueue(this.queue, PENDING_QUEUE_LIMIT)
    this.queue = result.queue
    const kept = new Set(result.queue.map(heartbeatMergeKeyOf))
    const retired = before.filter((entry) => !kept.has(heartbeatMergeKeyOf(entry)))
    this.emitRetire(retired)
    this.log('warn', `[wakatime] pending queue over limit, compressed ${result.merged} heartbeats`)
  }

  /* 记一条批次级上报记录(受 REPORT_LOG_LIMIT 截断) */
  private appendBatchReport(entry: Omit<ReportEntry, 'id' | 'time'>): void {
    this.batches.push({ ...entry, id: randomUUID(), time: Date.now() })
    if (this.batches.length > REPORT_LOG_LIMIT) this.batches.splice(0, this.batches.length - REPORT_LOG_LIMIT)
  }

  /* 记一条失败任务的记录行: 它是该任务在界面上唯一的重试入口, 因此单独计数,
     与失败列表同上限(FAILED_TASK_LIMIT), 不受批次记录上限挤占 */
  private appendTaskReport(entry: Omit<ReportEntry, 'id' | 'time'>): void {
    this.tasks.push({ ...entry, id: randomUUID(), time: Date.now() })
    if (this.tasks.length > FAILED_TASK_LIMIT) {
      const dropped = this.tasks.length - FAILED_TASK_LIMIT
      this.tasks.splice(0, dropped)
      this.log('warn', `[wakatime] task report log over limit, dropped ${dropped} oldest entries`)
    }
  }

  /* 记一条失败任务(附一条可点击重试的 task 记录) */
  private appendFailedTask(entry: PendingHeartbeatEntry, error: string, meta?: { batchId?: string, retryCount?: number, errorKind?: ReportErrorKind }): void {
    const task: FailedPushTask = {
      id: randomUUID(),
      heartbeat: entry.heartbeat,
      attempts: entry.attempts,
      enqueuedAt: entry.enqueuedAt,
      failedAt: Date.now(),
    }
    /* 离开待发队列进入失败列表: 与成功送达一样登记旧键墓碑, 旧 profile 的队列快照不能把它复活后重发 */
    this.emitRetire([entry])
    this.failed.push(task)
    if (this.failed.length > FAILED_TASK_LIMIT) {
      const dropped = this.failed.length - FAILED_TASK_LIMIT
      const evicted = this.failed.splice(0, dropped)
      this.emitRetireFailed(evicted.map((item) => item.id))
      this.log('warn', `[wakatime] failed task list over limit, dropped ${dropped} oldest entries`)
    }
    this.appendTaskReport({ kind: 'task', count: 1, ok: false, state: 'failed', error, taskId: task.id, ...(meta ?? {}), ...detailOf([entry]) })
  }

  /* 上报一批:单条走 heartbeats,多条走 bulk;返回逐条结果(undefined 表示已送达).
     心跳请求不在 HTTP 层内部重试(maxRetries=0), 统一由队列层结算; 批次标识写入日志便于对照 */
  private async deliver(heartbeats: Heartbeat[], batchId: string): Promise<(WakaTimeError | undefined)[]> {
    const auth = await this.tokenProvider()
    if (heartbeats.length === 1) {
      const response = await this.http.request<unknown>(HEARTBEATS_PATH, {
        method: 'POST',
        body: heartbeats[0],
        auth,
        maxRetries: HEARTBEAT_MAX_RETRIES,
      })
      const skip = skipOf(response)
      /* 服务端明确表示 duplicate skip(202 skip): 视为已送达, 不再作为可重试失败回队重发 */
      if (skip !== null) this.log('info', `[wakatime] heartbeat skipped by server batch=${batchId}: ${skip}`)
      return [undefined]
    }
    const results: (WakaTimeError | undefined)[] = new Array(heartbeats.length).fill(undefined)
    for (let index = 0; index < heartbeats.length; index += BULK_HEARTBEAT_LIMIT) {
      const chunk = heartbeats.slice(index, index + BULK_HEARTBEAT_LIMIT)
      const response = await this.http.request<unknown>(HEARTBEATS_BULK_PATH, {
        method: 'POST',
        body: chunk,
        auth,
        maxRetries: HEARTBEAT_MAX_RETRIES,
      })
      const chunkResults = this.bulkResults(response, chunk.length)
      for (let offset = 0; offset < chunkResults.length; offset += 1) results[index + offset] = chunkResults[offset]
    }
    return results
  }

  /* bulk 逐条结果: 无响应体视为整批已送达(官方 2xx 可以没有体);
     有体但形状不认识或条数不匹配时, 明确归类为 bulk-shape(消耗尝试次数、有界退避)并携带原始响应摘要,
     与网络失败/凭证失败分离; 明确带 skip(duplicate skip)的条目按已送达处理 */
  private bulkResults(response: unknown, expected: number): (WakaTimeError | undefined)[] {
    const delivered: (WakaTimeError | undefined)[] = new Array(expected).fill(undefined)
    if (response === undefined || response === null) return delivered
    const entries = this.bulkResponseEntries(response)
    if (entries === null) {
      const error = new WakaTimeError(0, `bulk heartbeat response shape not recognized; response summary: ${summarizeResponse(response)}`, 'bulk_response_shape', { kind: 'bulk-shape' })
      return new Array(expected).fill(error)
    }
    if (entries.length !== expected) {
      const error = new WakaTimeError(0, `bulk heartbeat response entry count mismatch: expected ${expected}, got ${entries.length}; response summary: ${summarizeResponse(response)}`, 'bulk_response_count', { kind: 'bulk-shape' })
      return new Array(expected).fill(error)
    }
    return entries.map((entry) => {
      const failure = this.bulkEntryFailure(entry)
      if (failure === null) return undefined
      return new WakaTimeError(failure.status, `bulk heartbeat rejected: ${failure.detail}`, failure.code, {
        ...(failure.kind === undefined ? {} : { kind: failure.kind }),
        ...(failure.uncertain === true ? { uncertain: true } : {}),
      })
    })
  }

  /* bulk 结果列表: 官方响应形如 {"responses":[[<响应体>,<状态码>], ...]}
     (见 wakatime-cli 的 heartbeat.go), 同时兼容顶层数组与 data 数组两种历史形态 */
  private bulkResponseEntries(response: unknown): unknown[] | null {
    if (Array.isArray(response)) return response
    if (typeof response !== 'object' || response === null) return null
    const record = response as { responses?: unknown, data?: unknown }
    if (Array.isArray(record.responses)) return record.responses
    if (Array.isArray(record.data)) return record.data
    return null
  }

  /* 单条 bulk 结果: 官方形态是 [响应体, 状态码]; 历史形态是带 error 或 status_code 的对象.
     只有 2xx 视为送达; 0/负数/非整数/1xx 与形状不认识归为 bulk-shape; 3xx 未跟随重定向按结果未知延迟重试;
     明确 duplicate skip 的条目视为已送达; 5xx 标记结果未知 */
  private bulkEntryFailure(entry: unknown): { status: number, detail: string, code?: string, kind?: 'bulk-shape' | 'unknown', uncertain?: boolean } | null {
    if (Array.isArray(entry)) {
      const body = entry[0]
      const status = typeof entry[1] === 'number' ? entry[1] : Number.NaN
      if (!Number.isFinite(status) || !Number.isInteger(status) || status < 100) {
        return { status: 0, detail: `bulk response entry without a valid status code; summary: ${summarizeResponse(entry)}`, code: 'bulk_response_entry_shape', kind: 'bulk-shape' }
      }
      if (status < 200) {
        return { status: 0, detail: `bulk response entry has a non-final status code ${status}; summary: ${summarizeResponse(entry)}`, code: 'bulk_response_entry_shape', kind: 'bulk-shape' }
      }
      if (skipOf(body) !== null) return null
      if (status < 300) return null
      const detail = typeof body === 'object' && body !== null
        ? String((body as { error?: unknown }).error ?? (body as { message?: unknown }).message ?? JSON.stringify(body))
        : String(body)
      if (status < 400) return { status, detail, kind: 'unknown', uncertain: true }
      if (status >= 500) return { status, detail, kind: 'unknown', uncertain: true }
      return { status, detail }
    }
    if (typeof entry !== 'object' || entry === null) {
      return { status: 0, detail: `bulk response entry shape not recognized; summary: ${summarizeResponse(entry)}`, code: 'bulk_response_entry_shape', kind: 'bulk-shape' }
    }
    const record = entry as { error?: unknown, status_code?: unknown, status?: unknown, skip?: unknown }
    if (skipOf(record) !== null) return null
    const rawCode = record.status_code !== undefined && record.status_code !== null
      ? record.status_code
      : record.status !== undefined && record.status !== null ? record.status : null
    let code: number | null = null
    if (rawCode !== null) {
      if (typeof rawCode !== 'number' || !Number.isFinite(rawCode) || !Number.isInteger(rawCode) || rawCode < 100) {
        return { status: 0, detail: `bulk response entry without a valid status code; summary: ${summarizeResponse(entry)}`, code: 'bulk_response_entry_shape', kind: 'bulk-shape' }
      }
      code = rawCode
      if (code < 200) {
        return { status: 0, detail: `bulk response entry has a non-final status code ${code}; summary: ${summarizeResponse(entry)}`, code: 'bulk_response_entry_shape', kind: 'bulk-shape' }
      }
    }
    const failure = record.error
    const failed = failure !== undefined && failure !== null && failure !== false && failure !== ''
    const detail = typeof failure === 'string' ? failure : JSON.stringify(failure ?? code)
    if (code !== null && code >= 300 && code < 400) return { status: code, detail, kind: 'unknown', uncertain: true }
    if (!failed && (code === null || code < 300)) return null
    const status = code !== null && code >= 400 ? code : 400
    if (status >= 500) return { status, detail, kind: 'unknown', uncertain: true }
    return { status, detail }
  }

  /* 按配置裁剪可选字段 */
  private prepare(heartbeat: Heartbeat): Heartbeat {
    const copy: Heartbeat = {
      entity: heartbeat.entity,
      type: heartbeat.type,
      time: heartbeat.time,
      category: heartbeat.category,
      project: heartbeat.project,
      branch: heartbeat.branch,
      language: heartbeat.language,
      lines: heartbeat.lines,
      /* 队列压缩会把相邻两条的 AI 计数(含行变动)相加,故裁剪时需一并转发 */
      ai_line_changes: heartbeat.ai_line_changes,
      is_write: heartbeat.is_write,
      ai_session: heartbeat.ai_session,
      machine_name: heartbeat.machine_name,
      user_agent: heartbeat.user_agent,
    }
    if (this.options.includeTokens) {
      copy.ai_input_tokens = heartbeat.ai_input_tokens
      copy.ai_output_tokens = heartbeat.ai_output_tokens
      /* 缓存命中 TOKEN 随 Token 用量字段一并裁剪(官方统计字段名 ai_cached_input_tokens) */
      copy.ai_cached_input_tokens = heartbeat.ai_cached_input_tokens
    }
    if (this.options.includePrompts) {
      copy.ai_prompt_length = heartbeat.ai_prompt_length
    }
    return copy
  }

  /* 待发送状态变更通知(落盘由调用方防抖) */
  private notifyPending(): void {
    this.options.onPendingChange?.(this.pendingState())
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.options.logger?.[level]?.(message)
  }
}

/* 上报记录详情:心跳类别计数与项目/分支(失败行的原因另记 error,由界面并列展示).
   内容只由心跳字段拼成,不含自然语言,故不随界面语言变化 */
/* 定时等待: 用于给"等在途推送结算"加上时长上限 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function describeHeartbeats(entries: readonly PendingHeartbeatEntry[]): string {
  const counts = new Map<string, number>()
  const projects = new Set<string>()
  const branches = new Set<string>()
  for (const { heartbeat } of entries) {
    if (heartbeat.category !== undefined) counts.set(heartbeat.category, (counts.get(heartbeat.category) ?? 0) + 1)
    if (heartbeat.project !== undefined && heartbeat.project !== '') projects.add(heartbeat.project)
    if (heartbeat.branch !== undefined && heartbeat.branch !== '') branches.add(heartbeat.branch)
  }
  const parts = [...counts].map(([category, count]) => (count > 1 ? `${category} ×${count}` : category))
  /* 项目与分支只有在本批完全一致时才写,混合批次只保留类别计数 */
  const project = projects.size === 1 ? [...projects][0] : undefined
  const branch = branches.size === 1 ? [...branches][0] : undefined
  if (project !== undefined) parts.push(branch !== undefined ? `${project}@${branch}` : project)
  return parts.join(' · ')
}

/* 详情字段的就绪形态:无内容时不写该字段(旧记录与空批次保持原样) */
function detailOf(entries: readonly PendingHeartbeatEntry[]): { detail?: string } {
  const detail = describeHeartbeats(entries)
  return detail === '' ? {} : { detail }
}

/* 凭证被拒判定: 401 一定是凭证不可用(过期/撤销);
   403 要看错误体 —— 官方在权限或 scope 不足时回 403 并带 requires scopes 之类文案,
   而账号被禁用、实体被拒等 403 与凭证无关, 若一并按凭证问题永久轮转,
   队列永不收敛且界面上看不到任何可处理项; 这类 403 按可重试失败累计次数, 3 次后进失败列表 */
function isCredentialRejected(error: unknown): boolean {
  if (!(error instanceof WakaTimeError)) return false
  if (error.status === 401) return true
  if (error.status !== 403) return false
  const text = `${error.message} ${error.code ?? ''}`.toLowerCase()
  /* 不匹配裸 forbidden: 官方最常见的 403 错误体就是 {"error":"Forbidden"}, 与凭证无关,
     一并按凭证失效处理会让队列永不收敛且界面无可处理项 */
  return /scope|permission|unauthor|credential|api key|token/.test(text)
}

/* 限流判定: 429 与心跳本身无关, 回队尾轮转且不计尝试次数 */
function isRateLimited(error: unknown): boolean {
  return error instanceof WakaTimeError && error.status === 429
}

/* 终态失败判定:载荷类错误重试无意义,直接进失败列表(429 与 5xx 仍可重试) */
function isTerminalError(error: unknown): boolean {
  if (!(error instanceof WakaTimeError)) return false
  return error.status === 400 || error.status === 404 || error.status === 413 || error.status === 422
}

/* bulk 响应形状/条数异常: 独立于网络/凭证失败的有界重试分类 */
function isBulkShapeError(error: unknown): boolean {
  return error instanceof WakaTimeError && error.kind === 'bulk-shape'
}

/* 结果未知: 超时/响应丢失/5xx 等无法确认服务端是否已收货的失败 */
function isUnknownResult(error: unknown): boolean {
  return error instanceof WakaTimeError && (error.uncertain || error.kind === 'unknown')
}

/* 心跳实体类型与分类的合法取值(恢复快照时的白名单) */
const ENTITY_TYPES: readonly HeartbeatEntityType[] = ['file', 'app', 'domain', 'url']
const CATEGORIES: readonly HeartbeatCategory[] = ['coding', 'debugging', 'researching', 'ai coding', 'learning']
/* 上报记录稳定错误分类白名单(恢复快照用) */
const REPORT_ERROR_KINDS: readonly ReportErrorKind[] = ['credential', 'rateLimit', 'network', 'response', 'responseShape', 'payload', 'unknown']
/* 快照中的字符串字段与数值字段白名单(其余字段一律丢弃) */
const STRING_FIELDS = ['project', 'branch', 'ai_session', 'machine_name', 'language', 'user_agent'] as const
const NUMBER_FIELDS = ['ai_input_tokens', 'ai_output_tokens', 'ai_prompt_length', 'ai_line_changes', 'ai_cached_input_tokens', 'lines'] as const

/* 单条心跳归一化:只接受白名单字段与合法类型,损坏或被篡改的文件内容不会进入上报载荷 */
function normalizeHeartbeat(value: unknown): Heartbeat | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.entity !== 'string' || raw.entity === '') return undefined
  if (typeof raw.type !== 'string' || !ENTITY_TYPES.includes(raw.type as HeartbeatEntityType)) return undefined
  if (typeof raw.time !== 'number' || !Number.isFinite(raw.time) || raw.time <= 0) return undefined
  const heartbeat: Heartbeat = {
    entity: raw.entity,
    type: raw.type as HeartbeatEntityType,
    time: raw.time,
  }
  if (typeof raw.category === 'string' && CATEGORIES.includes(raw.category as HeartbeatCategory)) {
    heartbeat.category = raw.category as HeartbeatCategory
  }
  for (const key of STRING_FIELDS) {
    const field = raw[key]
    if (typeof field === 'string') heartbeat[key] = field
  }
  for (const key of NUMBER_FIELDS) {
    const field = raw[key]
    if (typeof field === 'number' && Number.isFinite(field) && field >= 0) heartbeat[key] = field
  }
  if (typeof raw.is_write === 'boolean') heartbeat.is_write = raw.is_write
  return heartbeat
}

/* 非负整数归一化 */
function nonNegative(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/* 待发送状态归一化:丢弃无效条目,队列与失败列表按上限只保留最新一批.
   onDrop 把载入期因上限被丢弃的条数交给调用方告警(截断不能静默) */
export function normalizePendingState(value: unknown, onDrop?: (scope: string, count: number) => void): PendingHeartbeatState {
  const state: PendingHeartbeatState = { queue: [], failed: [], report: [] }
  if (typeof value !== 'object' || value === null) return state
  const raw = value as { queue?: unknown, buffer?: unknown, failed?: unknown, report?: unknown }
  /* buffer 为旧版字段(单缓冲模型),按队列条目迁移 */
  const legacyBuffer = Array.isArray(raw.buffer) ? raw.buffer : []
  const queueAll = [...legacyBuffer, ...(Array.isArray(raw.queue) ? raw.queue : [])]
  const queueRaw = queueAll.slice(-PENDING_QUEUE_LIMIT)
  if (queueAll.length > queueRaw.length) onDrop?.('queue', queueAll.length - queueRaw.length)
  /* 同身份条目归并计数: 旧版本写下的同毫秒重复心跳各带自己的 Token 计数,
     按集合去重会整条丢一条, 按身份合并才不丢量; 跨秒窗口归并留给引擎 restorePending */
  const queueByKey = new Map<string, PendingHeartbeatEntry>()
  for (const item of queueRaw) {
    if (typeof item !== 'object' || item === null) continue
    /* 旧版条目是裸心跳,新版是 { heartbeat, enqueuedAt, attempts } */
    const candidate = 'heartbeat' in item ? (item as { heartbeat?: unknown, enqueuedAt?: unknown, attempts?: unknown, retryAt?: unknown, unknownAt?: unknown, sendCount?: unknown, resetAt?: unknown, origin?: unknown }) : undefined
    const heartbeat = normalizeHeartbeat(candidate ? candidate.heartbeat : item)
    if (!heartbeat) continue
    const entry: PendingHeartbeatEntry = {
      heartbeat,
      enqueuedAt: nonNegative(candidate?.enqueuedAt, 0),
      attempts: nonNegative(candidate?.attempts, 0),
    }
    if (typeof candidate?.retryAt === 'number' && Number.isFinite(candidate.retryAt) && candidate.retryAt > 0) entry.retryAt = candidate.retryAt
    if (typeof candidate?.unknownAt === 'number' && Number.isFinite(candidate.unknownAt) && candidate.unknownAt > 0) entry.unknownAt = candidate.unknownAt
    if (typeof candidate?.sendCount === 'number' && Number.isFinite(candidate.sendCount) && candidate.sendCount > 0) entry.sendCount = candidate.sendCount
    if (typeof candidate?.resetAt === 'number' && Number.isFinite(candidate.resetAt) && candidate.resetAt > 0) entry.resetAt = candidate.resetAt
    if (candidate?.origin === 'shared') entry.origin = 'shared'
    const key = heartbeatMergeKeyOf(entry)
    const existing = queueByKey.get(key)
    queueByKey.set(key, existing === undefined ? entry : mergeSameIdentity(existing, entry))
  }
  state.queue = [...queueByKey.values()]
  if (Array.isArray(raw.failed)) {
    const failedRaw = raw.failed.slice(-FAILED_TASK_LIMIT)
    if (raw.failed.length > failedRaw.length) onDrop?.('failed', raw.failed.length - failedRaw.length)
    for (const item of failedRaw) {
      if (typeof item !== 'object' || item === null) continue
      const candidate = item as { id?: unknown, heartbeat?: unknown, attempts?: unknown, enqueuedAt?: unknown, failedAt?: unknown }
      const heartbeat = normalizeHeartbeat(candidate.heartbeat)
      if (!heartbeat) continue
      state.failed.push({
        id: typeof candidate.id === 'string' && candidate.id !== '' ? candidate.id : randomUUID(),
        heartbeat,
        attempts: nonNegative(candidate.attempts, PUSH_TASK_MAX_ATTEMPTS),
        enqueuedAt: nonNegative(candidate.enqueuedAt, 0),
        failedAt: nonNegative(candidate.failedAt, 0),
      })
    }
  }
  if (Array.isArray(raw.report)) {
    for (const item of raw.report) {
      if (typeof item !== 'object' || item === null) continue
      const candidate = item as Record<string, unknown>
      const kind = candidate.kind === 'task' ? 'task' : 'batch'
      const state2 = candidate.state === 'failed' || candidate.state === 'retried' ? candidate.state : undefined
      const entry: ReportEntry = {
        id: typeof candidate.id === 'string' && candidate.id !== '' ? candidate.id : randomUUID(),
        time: nonNegative(candidate.time, 0),
        kind,
        count: nonNegative(candidate.count, 1),
        ok: candidate.ok === true,
      }
      if (state2 !== undefined) entry.state = state2
      if (typeof candidate.error === 'string') entry.error = candidate.error
      if (typeof candidate.detail === 'string' && candidate.detail !== '') entry.detail = candidate.detail
      if (typeof candidate.taskId === 'string') entry.taskId = candidate.taskId
      if (typeof candidate.batchId === 'string' && candidate.batchId !== '') entry.batchId = candidate.batchId
      if (typeof candidate.retryCount === 'number' && Number.isFinite(candidate.retryCount) && candidate.retryCount >= 0) entry.retryCount = candidate.retryCount
      if (typeof candidate.errorKind === 'string' && REPORT_ERROR_KINDS.includes(candidate.errorKind as ReportErrorKind)) {
        entry.errorKind = candidate.errorKind as ReportErrorKind
      }
      state.report.push(entry)
    }
    /* 任务行与批次行分别按自己的上限截断: 任务行排在数组头部, 统一截尾会先丢掉重试入口 */
    const reportBefore = state.report.length
    state.report = trimReportLog(state.report)
    if (reportBefore > state.report.length) onDrop?.('report', reportBefore - state.report.length)
  }
  return state
}

export type {
  FailedPushTask,
  Heartbeat,
  HeartbeatCategory,
  HeartbeatEntityType,
  HeartbeatEngine,
  HeartbeatEnqueueOptions,
  PendingHeartbeatEntry,
  PendingHeartbeatState,
  ReportEntry,
  ReportErrorKind,
  TransmissionStatus,
} from './types'
