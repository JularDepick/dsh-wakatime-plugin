/*
 * 心跳推送引擎实现
 * 作者: JularDepick
 *
 * 单队列推送模型:采集面把心跳追加到待发送队列尾部(不立即发送),
 * 推送轮(push)从队首取一批发送:
 * - 批量大小 = 积压 < PUSH_BATCH_THRESHOLD 时取 1 条;否则取 积压 ÷ PUSH_BATCH_DIVISOR
 *   (向下取整,并以 WakaTime bulk 上限 BULK_HEARTBEAT_LIMIT 截断),整批放进同一次请求,
 *   每条心跳保留自己的身份与时间戳(零失真);
 * - 成功:整批出队并记一条 batch 上报记录;
 * - 可重试失败(429/5xx/网络):整批回队尾,逐条累加尝试次数,达到 PUSH_TASK_MAX_ATTEMPTS
 *   的进入失败列表并各记一条 task 失败记录;
 * - 载荷类终态失败(400/404/413/422):不重试,直接进失败列表并记录(413 批量超限先拆成单条);凭证被拒(401/403)
 *   视同未配置凭证,整批移到队尾轮转且不计尝试次数;
 * - 未配置凭证:不算失败、不计尝试次数,整批移到队尾轮转并结束本轮(配置凭证后自然续推);
 *   轮转而非放回队首, 是为了让整条队列都能轮到, 避免队尾新心跳永久饥饿。
 * 未达到队列上限时不做任何压缩,心跳数量与时间戳保持原样。
 * 队列、失败列表与上报记录经 onPendingChange 通知调用方落盘(防抖),
 * 启动时经 restorePending 载入并按心跳身份去重。
 */

import { randomUUID } from 'node:crypto'
import {
  BULK_HEARTBEAT_LIMIT,
  FAILED_TASK_LIMIT,
  HEARTBEATS_BULK_PATH,
  HEARTBEATS_PATH,
  HEARTBEAT_MAX_RETRIES,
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
} from '../constants'
import { NotAuthenticatedError } from '../errors'
import type { AuthHeader, HttpClient } from '../http'
import { WakaTimeError } from '../http'
import { compressPendingQueue, mergeSameIdentity, trimReportLog } from './compress'
import { heartbeatMergeKeyOf } from './identity'
import type {
  FailedPushTask,
  Heartbeat,
  HeartbeatCategory,
  HeartbeatEngine,
  HeartbeatEntityType,
  PendingHeartbeatEntry,
  PendingHeartbeatState,
  ReportEntry,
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
  /* 在途推送的完成信号(手动重试前等待它结算) */
  private inFlight: Promise<void> | undefined
  /* 在途批次: 仍算"未送达". 落盘时若当成已出队, 卸载落盘或进程被杀就会把没确认送达的心跳一起抹掉 */
  private inFlightBatch: PendingHeartbeatEntry[] = []
  /* 上次"凭证被拒"记录时刻:凭证持续失效时按间隔节流, 避免刷满上报记录 */
  private lastRejectLoggedAt = 0
  /* 连续可重试失败轮数与熔断到期时刻(见 PUSH_FAILURE_BREAKER_*): 长时间外部故障时保护积压与尝试预算 */
  private retryableFailureStreak = 0
  private breakerOpenUntil = 0
  /* 降级态: 熔断一旦触发就置位, 期间可重试失败不再消耗单条尝试预算;
     这样才能真正避免"长时间外部故障把整条积压烧进失败列表", 推送成功即复位 */
  /* 熔断期间由 breakerOpenUntil 直接闸住推送; 不再另设降级标志,
     尝试预算的冻结改由 suppressesAttempt 按错误类别决定 */
  /* 最近一次推送成功的时刻:从未成功为 null, 状态接口据此区分"从没上报成功"与"暂时积压" */
  private lastSuccessAt: number | null = null
  /* 凭证被拒的运行态: 凭证一直无效时界面与工具面据此提示, 而不是只留一条节流日志 */
  private credentialRejected: { message: string; at: number } | null = null
  /* 批量载荷超限后改为逐条发送: 413 可能是"这一批太大", 不能整批判死 */
  private singleBatch = false

  constructor(http: HttpClient, tokenProvider: TokenProvider, options: HeartbeatEngineOptions) {
    this.http = http
    this.tokenProvider = tokenProvider
    this.options = options
  }

  /* 更新运行选项(enabled/字段裁剪),不替换 logger 与落盘回调 */
  updateOptions(patch: Partial<HeartbeatEngineOptions>): void {
    this.options = { ...this.options, ...patch }
  }

  /* 入队一条心跳: 与队内同毫秒同身份的条目合并计数, 否则追加到队尾并按上限压缩(仅在超限时) */
  enqueue(heartbeat: Heartbeat): void {
    if (!this.options.enabled) return
    this.appendEntry({ heartbeat: this.prepare(heartbeat), enqueuedAt: Date.now(), attempts: 0 })
  }

  /* 统一入队入口: 心跳时间由采集面取整到秒, 同一秒内的同身份事件会折叠成一条,
     逐字节相同的心跳会被服务端记为重复上报, 故先把同秒同身份的已有条目找出来合并计数再决定是否追加;
     手动重试也走这里, 避免绕过该不变量 */
  private appendEntry(entry: PendingHeartbeatEntry): void {
    const index = this.findSameIdentity(entry)
    const existing = index >= 0 ? this.queue[index] : undefined
    if (existing !== undefined) {
      this.queue[index] = mergeSameIdentity(existing, entry)
    } else {
      this.queue.push(entry)
    }
    this.compressIfNeeded()
    this.notifyPending()
  }

  /* 从队尾向前找同秒同身份的条目: 时间戳先做数值比较, 只有同秒候选才计算归并键.
     队列在轮转后不再严格按时间有序, 故不能在中途停止, 否则同秒条目会漏合并 */
  private findSameIdentity(entry: PendingHeartbeatEntry): number {
    const key = heartbeatMergeKeyOf(entry)
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const candidate = this.queue[index]
      if (candidate === undefined) continue
      /* 轮转会把旧心跳推到队尾, 队列不再严格按时间有序: 不能一见时间戳不同就停,
         否则同秒同身份的心跳被漏合并, 服务端判为重复且 AI 计数被拆成两条 */
      if (candidate.heartbeat.time !== entry.heartbeat.time) continue
      if (heartbeatMergeKeyOf(candidate) === key) return index
    }
    return -1
  }

  /* 推送一轮:取队首一批发送并结算结果;
     返回是否真的发起了一轮:重入保护、开关关闭与空队列都算没发起,调用方据此区分"已投递"与"没动" */
  async push(): Promise<boolean> {
    if (!this.options.enabled) return false
    if (this.pushing) return false
    /* 熔断期间不发起推送: 积压留在队列且不消耗尝试次数, 冷却到期后放一轮探测 */
    if (Date.now() < this.breakerOpenUntil) return false
    const size = this.batchSize()
    if (size === 0) return false
    this.pushing = true
    const task = (async () => {
      /* 积压高时在同一轮里连续发多批: 每批仍受 bulk 条数上限约束,
         把排水量抬到与长 PTC 会话的生成速率同量级, 避免队列长期贴着上限被压缩 */
      for (let round = 0; round < PUSH_DRAIN_ROUNDS; round += 1) {
        const next = this.batchSize()
        if (next === 0) break
        await this.deliverBatch(next)
        /* 熔断刚被触发, 或凭证被拒: 这一轮不必再试, 交给下一次定时轮 */
        if (Date.now() < this.breakerOpenUntil) break
      }
    })()
    this.inFlight = task
    try {
      await task
    } finally {
      this.pushing = false
      this.inFlight = undefined
    }
    return true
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

  /* 结算一批推送:成功整批出队,失败按终态/可重试分类 */
  private async deliverBatch(size: number): Promise<void> {
    const batch = this.queue.splice(0, size)
    this.inFlightBatch = batch
    try {
      /* 逐条结算: 被拒的按单条分类, 其余视为已送达(不回队, 避免整批重复上报) */
      const results = await this.deliver(batch.map((entry) => entry.heartbeat))
      const failures: { entry: PendingHeartbeatEntry, error: WakaTimeError }[] = []
      for (let index = 0; index < batch.length; index += 1) {
        const error = results[index]
        const entry = batch[index]
        if (error !== undefined && entry !== undefined) failures.push({ entry, error })
      }
      if (failures.length > 0 && failures.length < batch.length) {
        /* 部分成功: 服务端确实收到了一部分, 状态面的"最近成功时刻"要跟着更新 */
        this.lastSuccessAt = Date.now()
        this.notePushSuccess()
      }
      if (failures.length === 0) {
        this.singleBatch = false
        /* 全部送达才说明凭证可用: 下一次被拒重新记一条 */
        this.lastRejectLoggedAt = 0
        this.credentialRejected = null
        this.lastSuccessAt = Date.now()
        this.notePushSuccess()
        this.appendBatchReport({ kind: 'batch', count: batch.length, ok: true, ...detailOf(batch) })
        this.log('info', `[wakatime] pushed ${batch.length} heartbeats`)
        return
      }
      /* 部分成功: 逐条结算. 单条里也可能出现 401/权限类 403(整批 2xx 但该条被拒),
         这些与整批被拒同等待遇: 回队尾轮转、不计尝试次数, 否则 3 轮后进失败列表,
         凭证修好也不会自动续传 */
      const rejected = failures.filter((item) => isCredentialRejected(item.error))
      const rateLimited = failures.filter((item) => !isCredentialRejected(item.error) && isRateLimited(item.error))
      const retryable = failures.filter((item) => !isCredentialRejected(item.error) && !isRateLimited(item.error))
      if (rejected.length === 0) {
        this.lastRejectLoggedAt = 0
        this.credentialRejected = null
      }
      for (const { entry, error } of retryable) {
        const attempts = this.suppressesAttempt(error) ? entry.attempts : entry.attempts + 1
        if (isTerminalError(error) || attempts >= PUSH_TASK_MAX_ATTEMPTS) {
          this.appendFailedTask({ ...entry, attempts }, error.message)
        } else {
          this.queue.push({ ...entry, attempts })
        }
      }
      if (retryable.length > 0) {
        const reason = retryable[0]?.error.message ?? 'unknown'
        this.appendBatchReport({ kind: 'batch', count: retryable.length, ok: false, error: reason, ...detailOf(retryable.map((item) => item.entry)) })
        /* 部分成功说明链路是通的, 不计熔断; 只有整批都没送达才累计 */
        if (retryable.length === batch.length) this.noteRetryableFailure()
        this.log('warn', `[wakatime] push partially failed: ${retryable.length}/${batch.length} heartbeats rejected: ${reason}`)
      }
      if (rateLimited.length > 0) {
        this.queue.push(...rateLimited.map((item) => item.entry))
        const now = Date.now()
        if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
          this.lastRejectLoggedAt = now
          this.appendBatchReport({ kind: 'batch', count: rateLimited.length, ok: false, error: 'rate limited', ...detailOf(rateLimited.map((item) => item.entry)) })
          this.log('warn', `[wakatime] rate limited for ${rateLimited.length} heartbeat(s), kept in queue`)
        }
      }
      if (rejected.length > 0) {
        this.queue.push(...rejected.map((item) => item.entry))
        const message = rejected[0]?.error.message ?? 'credential rejected'
        this.credentialRejected = { message, at: Date.now() }
        const now = Date.now()
        if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
          this.lastRejectLoggedAt = now
          this.appendBatchReport({ kind: 'batch', count: rejected.length, ok: false, error: message, ...detailOf(rejected.map((item) => item.entry)) })
        }
        this.log('warn', `[wakatime] credential rejected for ${rejected.length} heartbeat(s), kept in queue: ${message}`)
      }
    } catch (error) {
      /* 凭证不可用(两槽未齐备, 或两槽被判定不是同一账号):不丢失、不计尝试次数,整批移到队尾轮转.
         放回队首会让同一批最旧的心跳被反复取走, 队尾新心跳永远轮不到(长期不可用时等于停摆);
         移到队尾后每轮从不同位置取批, 整条队列都能轮到. 心跳自带时间戳, 发送顺序不影响上报结果 */
      if (error instanceof NotAuthenticatedError) {
        this.queue.push(...batch)
        /* 这是"上报停摆"而不是普通信息: 默认 info 被 debug 开关抑制时这条路径将完全无痕.
           长期未配置凭证时每轮(含 30s 补推)都会命中, 按同一间隔节流, 免得刷满日志 */
        const now = Date.now()
        if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
          this.lastRejectLoggedAt = now
          this.log('warn', '[wakatime] credential slots incomplete or unusable, heartbeats stay queued')
        }
        return
      }
      const message = (error as Error).message
      /* 批量载荷超限(413): 可能只是这一批太大, 不整批判死; 下轮改逐条发送,
         单条仍 413 才按终态进失败列表 */
      if (error instanceof WakaTimeError && error.status === 413 && batch.length > 1) {
        this.singleBatch = true
        this.queue.push(...batch)
        this.log('warn', `[wakatime] batch payload too large (${batch.length} heartbeats), retrying one by one`)
        return
      }
      /* 429 限流不是心跳本身的问题: 与凭证不可用同样整批轮转且不计尝试次数,
         否则持续限流时整条积压会被逐轮推进失败列表, 恢复后也回不来 */
      if (error instanceof WakaTimeError && error.status === 429) {
        this.queue.push(...batch)
        const now = Date.now()
        if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
          this.lastRejectLoggedAt = now
          /* 限流要能在上报记录里看到, 否则界面只看到队列在涨而没有任何原因 */
          this.appendBatchReport({ kind: 'batch', count: batch.length, ok: false, error: message, ...detailOf(batch) })
          this.log('warn', `[wakatime] rate limited by the server, heartbeats stay queued: ${message}`)
        }
        return
      }
      /* 凭证不可用(令牌过期/被撤销/权限不足):与未配置凭证同等待遇,
         整批移到队尾轮转、不计尝试次数, 避免把积压烧进失败列表后按上限丢弃,
         同时避免队首那一批被反复重取导致队尾新心跳永久饥饿 */
      if (isCredentialRejected(error)) {
        this.queue.push(...batch)
        /* 记录运行态: 凭证无效时用户需要看到原因, 否则队列只会静默堆积 */
        this.credentialRejected = { message, at: Date.now() }
        /* 凭证持续失效时每轮推送都会命中, 按间隔只记一条, 避免把上报记录挤满 */
        const now = Date.now()
        if (now - this.lastRejectLoggedAt >= CREDENTIAL_REJECT_LOG_INTERVAL_MS) {
          this.lastRejectLoggedAt = now
          this.appendBatchReport({ kind: 'batch', count: batch.length, ok: false, error: message, ...detailOf(batch) })
        }
        this.log('warn', `[wakatime] credential rejected, heartbeat kept in queue: ${message}`)
        return
      }
      const terminal = isTerminalError(error)
      for (const entry of batch) {
        const attempts = this.suppressesAttempt(error) ? entry.attempts : entry.attempts + 1
        if (terminal || attempts >= PUSH_TASK_MAX_ATTEMPTS) {
          this.appendFailedTask({ ...entry, attempts }, message)
        } else {
          this.queue.push({ ...entry, attempts })
        }
      }
      this.appendBatchReport({ kind: 'batch', count: batch.length, ok: false, error: message, ...detailOf(batch) })
      this.log('warn', `[wakatime] push failed (${terminal ? 'terminal' : 'retryable'}): ${message}`)
      /* 只在整批都是可重试失败时计熔断: 终态失败已按条进失败列表, 不该拦后续推送 */
      if (!terminal) this.noteRetryableFailure()
    } finally {
      /* 批次已结算: 成功则条目确实不再需要, 失败则已按分类回队或进失败列表 */
      this.inFlightBatch = []
      this.compressIfNeeded()
      this.notifyPending()
    }
  }

  /* 是否冻结单条尝试预算: 服务级故障(网络异常或 5xx)一律不消耗次数, 与是否已熔断无关 ——
     熔断阈值是整批失败轮数, 小积压往往在熔断置位前就把单条预算烧完, 等不到保护.
     403/429 这类与外部故障无关的逐条拒绝照常累计, 否则它们会永远轮转,
     既不给用户可点的失败行, 队列也会一路涨到上限后被压缩 */
  private suppressesAttempt(error: unknown): boolean {
    if (!(error instanceof WakaTimeError)) return false
    return error.status === 0 || error.status >= 500
  }

  /* 记一次可重试失败: 连续达到阈值即熔断一段时间, 期间 push() 不发起请求.
     典型场景是外部服务长时间 5xx 或网络中断: 不熔断时每轮都会消耗一次单条尝试预算,
     十几分钟内整条积压就会全部进入失败列表, 之后新心跳还会被上限丢弃 */
  private noteRetryableFailure(): void {
    this.retryableFailureStreak += 1
    if (this.retryableFailureStreak < PUSH_FAILURE_BREAKER_THRESHOLD) return
    this.breakerOpenUntil = Date.now() + PUSH_FAILURE_BREAKER_COOLDOWN_MS
    this.retryableFailureStreak = 0
    this.log('warn', `[wakatime] push keeps failing, pausing for ${Math.round(PUSH_FAILURE_BREAKER_COOLDOWN_MS / 1000)}s; heartbeats stay queued`)
  }

  /* 成功送达后复位熔断: 链路已恢复, 之前的连续失败计数不再有意义 */
  private notePushSuccess(): void {
    this.retryableFailureStreak = 0
    this.breakerOpenUntil = 0
  }

  /* 手动重试一条失败任务:移回队尾并重置尝试次数,原失败记录标记为已重试 */
  retryFailedTask(id: string): boolean {
    const index = this.failed.findIndex((task) => task.id === id)
    if (index < 0) return false
    const [task] = this.failed.splice(index, 1)
    if (!task) return false
    this.appendEntry({ heartbeat: task.heartbeat, enqueuedAt: Date.now(), attempts: 0 })
    for (const entry of this.tasks) {
      if (entry.taskId === id && entry.state === 'failed') entry.state = 'retried'
    }
    /* 上报总开关关闭时这条会一直留在队列里: 明确说明, 免得用户以为重试失败 */
    if (!this.options.enabled) this.log('warn', '[wakatime] reporting is disabled, the retried task stays queued until it is enabled')
    this.log('info', `[wakatime] failed task ${id} requeued for retry`)
    this.notifyPending()
    return true
  }

  /* 载入待发送状态并与当前队列合并:启动时用,启动瞬间已入队的心跳不会被覆盖;
     磁盘条目先按身份归并(旧版本写下的同毫秒重复心跳各带自己的计数, 单纯按集合过滤会把其中一条整条丢掉),
     与内存里已有条目同身份时合并计数而不是丢弃, 避免丢掉磁盘侧的 Token 计数与已耗费次数 */
  restorePending(state: PendingHeartbeatState): void {
    const restoredByKey = new Map<string, PendingHeartbeatEntry>()
    for (const entry of state.queue) {
      const key = heartbeatMergeKeyOf(entry)
      const existing = restoredByKey.get(key)
      restoredByKey.set(key, existing === undefined ? { ...entry } : mergeSameIdentity(existing, entry))
    }
    /* 内存侧同身份只取第一条: 本进程队列不应出现同身份重复, 出现时以靠前者为合并基底 */
    const memoryIndex = new Map<string, number>()
    this.queue.forEach((entry, index) => {
      const key = heartbeatMergeKeyOf(entry)
      if (!memoryIndex.has(key)) memoryIndex.set(key, index)
    })
    const appended: PendingHeartbeatEntry[] = []
    for (const [key, entry] of restoredByKey) {
      const index = memoryIndex.get(key)
      const target = index === undefined ? undefined : this.queue[index]
      if (index !== undefined && target !== undefined) {
        this.queue[index] = mergeSameIdentity(target, entry)
      } else {
        appended.push(entry)
      }
    }
    const failedIds = new Set(this.failed.map((task) => task.id))
    const restoredFailed = state.failed.filter((task) => !failedIds.has(task.id))
    const batchIds = new Set(this.batches.map((entry) => entry.id))
    const taskIds = new Set(this.tasks.map((entry) => entry.id))
    const restoredBatches = state.report.filter((entry) => entry.kind !== 'task' && !batchIds.has(entry.id))
    const restoredTasks = state.report.filter((entry) => entry.kind === 'task' && !taskIds.has(entry.id))
    this.queue = [...appended, ...this.queue]
    const failedAll = [...restoredFailed.map((task) => ({ ...task })), ...this.failed]
    const batchesAll = [...restoredBatches.map((entry) => ({ ...entry })), ...this.batches]
    const tasksAll = [...restoredTasks.map((entry) => ({ ...entry })), ...this.tasks]
    this.failed = failedAll.slice(-FAILED_TASK_LIMIT)
    this.batches = batchesAll.slice(-REPORT_LOG_LIMIT)
    this.tasks = tasksAll.slice(-FAILED_TASK_LIMIT)
    /* 载入期截断与运行期截断同口径: 都必须留痕, 否则用户只看到"数字少了" */
    if (failedAll.length > this.failed.length) this.log('warn', `[wakatime] restored failed tasks over limit, dropped ${failedAll.length - this.failed.length}`)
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

  /* 当前待发送状态快照(供落盘;返回副本) */
  pendingState(): PendingHeartbeatState {
    /* 在途批次仍算"未送达": 落盘时若把它当成已出队, 卸载落盘或进程被杀就会把没确认送达的心跳一起抹掉 */
    const queue = this.inFlightBatch.length === 0 ? this.queue : [...this.inFlightBatch, ...this.queue]
    return {
      queue: queue.map((entry) => ({ ...entry })),
      failed: this.failed.map((task) => ({ ...task })),
      report: this.reportLog().map((entry) => ({ ...entry })),
    }
  }

  /* 上报记录(追加顺序,由前端按时间倒序展示):批次行与任务行合并视图.
     任务行单独计数(见 appendTaskReport), 不再被批次记录的上限挤掉 */
  reportLog(): readonly ReportEntry[] {
    return [...this.tasks, ...this.batches]
  }

  /* 本批推送条数:积压不足阈值时逐条,达到阈值后按积压 ÷ 除数(受 bulk 上限截断) */
  private batchSize(): number {
    const backlog = this.queue.length
    if (backlog === 0) return 0
    if (this.singleBatch) return 1
    if (backlog < PUSH_BATCH_THRESHOLD) return 1
    return Math.max(1, Math.min(BULK_HEARTBEAT_LIMIT, Math.floor(backlog / PUSH_BATCH_DIVISOR)))
  }

  /* 队列超限时做一次相邻两条合并压缩(保留较早那条 + AI 计数相加) */
  private compressIfNeeded(): void {
    if (this.queue.length <= PENDING_QUEUE_LIMIT) return
    const result = compressPendingQueue(this.queue, PENDING_QUEUE_LIMIT)
    this.queue = result.queue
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
      /* 任务记录行被截断等于同时吃掉重试入口, 与失败列表截断一样必须留痕 */
      this.log('warn', `[wakatime] task report log over limit, dropped ${dropped} oldest entries`)
    }
  }

  /* 记一条失败任务(附一条可点击重试的 task 记录) */
  private appendFailedTask(entry: PendingHeartbeatEntry, error: string): void {
    const task: FailedPushTask = {
      id: randomUUID(),
      heartbeat: entry.heartbeat,
      attempts: entry.attempts,
      enqueuedAt: entry.enqueuedAt,
      failedAt: Date.now(),
    }
    this.failed.push(task)
    if (this.failed.length > FAILED_TASK_LIMIT) {
      const dropped = this.failed.length - FAILED_TASK_LIMIT
      this.failed.splice(0, dropped)
      /* 失败列表截断会连可重试的入口一起丢掉, 必须留痕 */
      this.log('warn', `[wakatime] failed task list over limit, dropped ${dropped} oldest entries`)
    }
    this.appendTaskReport({ kind: 'task', count: 1, ok: false, state: 'failed', error, taskId: task.id, ...detailOf([entry]) })
  }

  /* 上报一批:单条走 heartbeats,多条走 bulk;返回逐条结果(undefined 表示已送达).
     批次级的凭证与网络失败仍以抛错表达, 由调用方按整批轮转处理 */
  private async deliver(heartbeats: Heartbeat[]): Promise<(WakaTimeError | undefined)[]> {
    const auth = await this.tokenProvider()
    if (heartbeats.length === 1) {
      await this.http.request(HEARTBEATS_PATH, {
        method: 'POST',
        body: heartbeats[0],
        auth,
        maxRetries: HEARTBEAT_MAX_RETRIES,
      })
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
     有体但形状不认识时整批按失败返回 —— 当成成功会把被拒的心跳静默丢掉, 既不重试也不留记录 */
  private bulkResults(response: unknown, expected: number): (WakaTimeError | undefined)[] {
    const delivered: (WakaTimeError | undefined)[] = new Array(expected).fill(undefined)
    if (response === undefined || response === null) return delivered
    const entries = this.bulkResponseEntries(response)
    if (entries === null || entries.length !== expected) {
      const error = new WakaTimeError(0, 'bulk heartbeat response shape not recognized')
      return new Array(expected).fill(error)
    }
    return entries.map((entry) => {
      const failure = this.bulkEntryFailure(entry)
      return failure === null ? undefined : new WakaTimeError(failure.status, `bulk heartbeat rejected: ${failure.detail}`)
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

  /* 单条 bulk 结果: 官方形态是 [响应体, 状态码]; 历史形态是带 error 或 status_code 的对象 */
  private bulkEntryFailure(entry: unknown): { status: number, detail: string } | null {
    if (Array.isArray(entry)) {
      const body = entry[0]
      /* 缺状态码的元组形状不认识: 按失败返回, 不静默当成成功(否则被拒的心跳直接被丢掉) */
      const status = typeof entry[1] === 'number' ? entry[1] : Number.NaN
      if (!Number.isFinite(status)) return { status: 0, detail: 'bulk response entry without a status code' }
      if (status < 400) return null
      const detail = typeof body === 'object' && body !== null
        ? String((body as { error?: unknown }).error ?? (body as { message?: unknown }).message ?? JSON.stringify(body))
        : String(body)
      return { status, detail }
    }
    if (typeof entry !== 'object' || entry === null) return null
    const record = entry as { error?: unknown, status_code?: unknown, status?: unknown }
    const code = typeof record.status_code === 'number'
      ? record.status_code
      : typeof record.status === 'number' ? record.status : null
    const failure = record.error
    const failed = failure !== undefined && failure !== null && failure !== false && failure !== ''
    if (!failed && (code === null || code < 400)) return null
    return {
      status: code !== null && code >= 400 ? code : 400,
      detail: typeof failure === 'string' ? failure : JSON.stringify(failure ?? code),
    }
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

/* 上报记录详情:心跳类别计数与项目/分支(失败行的原因另记 error,由界面并列展示)。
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

/* 心跳实体类型与分类的合法取值(恢复快照时的白名单) */
const ENTITY_TYPES: readonly HeartbeatEntityType[] = ['file', 'app', 'domain', 'url']
const CATEGORIES: readonly HeartbeatCategory[] = ['coding', 'debugging', 'researching', 'ai coding', 'learning']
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
     按集合去重会整条丢一条, 按身份合并才不丢量 */
  const queueByKey = new Map<string, PendingHeartbeatEntry>()
  for (const item of queueRaw) {
    if (typeof item !== 'object' || item === null) continue
    /* 旧版条目是裸心跳,新版是 { heartbeat, enqueuedAt, attempts } */
    const candidate = 'heartbeat' in item ? (item as { heartbeat?: unknown, enqueuedAt?: unknown, attempts?: unknown }) : undefined
    const heartbeat = normalizeHeartbeat(candidate ? candidate.heartbeat : item)
    if (!heartbeat) continue
    const entry: PendingHeartbeatEntry = {
      heartbeat,
      enqueuedAt: nonNegative(candidate?.enqueuedAt, 0),
      attempts: nonNegative(candidate?.attempts, 0),
    }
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
  PendingHeartbeatEntry,
  PendingHeartbeatState,
  ReportEntry,
  TransmissionStatus,
} from './types'
