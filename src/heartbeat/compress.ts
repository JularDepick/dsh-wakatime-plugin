/*
 * 待发送队列压缩
 * 作者: JularDepick
 *
 * 仅在队列超过上限时启用的降级手段:把相邻两条任务合并成一条,
 * 保留较早那条的身份(entity/类型/项目/分支/语言/会话/机器)与时间戳,
 * AI 计数(输入 TOKEN、输出 TOKEN、提示词长度、行变动)相加,
 * 从而在不丢 AI 指标的前提下把队列规模折半。
 * 编码时长依据的心跳时间戳会因此变稀疏,故只在超限时触发,正常推送路径不做任何压缩。
 * 另提供跨秒窗口归并(同身份且在窗口内的心跳累加计数)与同身份合并的公共构造。
 */

import { FAILED_TASK_LIMIT, HEARTBEAT_WINDOW_MS, REPORT_LOG_LIMIT } from '../constants'
import { heartbeatMergeKeyOf, heartbeatWindowKeyOf } from './identity'
import type { Heartbeat, PendingHeartbeatEntry, ReportEntry } from './types'

/* 两个可选计数相加:都为 undefined 时保持 undefined */
function addCounter(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined && right === undefined) return undefined
  return (left ?? 0) + (right ?? 0)
}

/* 两个可选时刻取较晚者: 结果未知的重发等待与未知记录都要保留更保守的一侧 */
function laterDefined(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Math.max(left, right)
}

/* 合并两条的公共实现: 身份与时间取较早那条, AI 计数相加, 尝试次数由调用方给出口径;
   结果未知等待时刻取较晚者(两条中任一条被延迟, 合并后的同窗口心跳一起等待) */
function mergeEntries(
  earlier: PendingHeartbeatEntry,
  later: PendingHeartbeatEntry,
  combineAttempts: (left: number, right: number) => number,
): PendingHeartbeatEntry {
  const base = earlier.heartbeat
  const merged: Heartbeat = { ...base }
  const inputTokens = addCounter(base.ai_input_tokens, later.heartbeat.ai_input_tokens)
  const outputTokens = addCounter(base.ai_output_tokens, later.heartbeat.ai_output_tokens)
  const promptLength = addCounter(base.ai_prompt_length, later.heartbeat.ai_prompt_length)
  const lineChanges = addCounter(base.ai_line_changes, later.heartbeat.ai_line_changes)
  const cachedInputTokens = addCounter(base.ai_cached_input_tokens, later.heartbeat.ai_cached_input_tokens)
  if (inputTokens !== undefined) merged.ai_input_tokens = inputTokens
  if (outputTokens !== undefined) merged.ai_output_tokens = outputTokens
  if (promptLength !== undefined) merged.ai_prompt_length = promptLength
  if (lineChanges !== undefined) merged.ai_line_changes = lineChanges
  if (cachedInputTokens !== undefined) merged.ai_cached_input_tokens = cachedInputTokens
  /* 手动重试的较新重置标记优先: 该侧的 attempts/retryAt/unknownAt 原样采用, 不再取较大/较晚值 */
  const earlierNewerReset = earlier.resetAt !== undefined && (later.resetAt === undefined || earlier.resetAt > later.resetAt)
  const laterNewerReset = later.resetAt !== undefined && (earlier.resetAt === undefined || later.resetAt > earlier.resetAt)
  let attempts: number
  let retryAt: number | undefined
  let unknownAt: number | undefined
  if (earlierNewerReset) {
    attempts = earlier.attempts
    retryAt = earlier.retryAt
    unknownAt = earlier.unknownAt
  } else if (laterNewerReset) {
    attempts = later.attempts
    retryAt = later.retryAt
    unknownAt = later.unknownAt
  } else {
    attempts = combineAttempts(earlier.attempts, later.attempts)
    retryAt = laterDefined(earlier.retryAt, later.retryAt)
    unknownAt = laterDefined(earlier.unknownAt, later.unknownAt)
  }
  const sendCount = Math.max(earlier.sendCount ?? 0, later.sendCount ?? 0)
  const resetAt = laterDefined(earlier.resetAt, later.resetAt)
  const origin = earlier.origin === 'shared' || later.origin === 'shared' ? 'shared' : undefined
  return {
    heartbeat: merged,
    enqueuedAt: Math.min(earlier.enqueuedAt, later.enqueuedAt),
    attempts,
    ...(sendCount > 0 ? { sendCount } : {}),
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(unknownAt === undefined ? {} : { unknownAt }),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(origin === undefined ? {} : { origin }),
  }
}

/* 合并相邻两条: 身份与时间取较早那条, AI 计数相加.
   供队列超限压缩使用: 两条可能是不同时间的心跳, 尝试次数取较大者(这一批确实已被尝试过) */
export function mergeAdjacentEntries(earlier: PendingHeartbeatEntry, later: PendingHeartbeatEntry): PendingHeartbeatEntry {
  return mergeEntries(earlier, later, Math.max)
}

/* 合并同身份的两条(入队去重, 载入与落盘归并): 计数相加, 身份取时间较早那条(时间相同取入队较早者).
   已计入预算的尝试次数取较大值: 新并入的心跳不应清掉正在重试条目的预算,
   否则 403(非凭证)或 bulk 响应异常在持续有新心跳并入时永远达不到耗尽条件;
   手动重试需要重置预算时由引擎在合并后显式清零 */
export function mergeSameIdentity(left: PendingHeartbeatEntry, right: PendingHeartbeatEntry): PendingHeartbeatEntry {
  const [earlier, later] = left.heartbeat.time < right.heartbeat.time
    ? [left, right]
    : right.heartbeat.time < left.heartbeat.time
      ? [right, left]
      : left.enqueuedAt <= right.enqueuedAt ? [left, right] : [right, left]
  return mergeEntries(earlier, later, Math.max)
}

/* 上报记录按类别分别截断: 任务行是失败任务在界面上唯一的重试入口,
   与批次行共用一个上限会在积压场景下把它挤掉, 故任务行用失败列表的上限, 批次行用记录上限 */
export function trimReportLog(
  entries: readonly ReportEntry[],
  taskLimit: number = FAILED_TASK_LIMIT,
  batchLimit: number = REPORT_LOG_LIMIT,
): ReportEntry[] {
  const tasks: ReportEntry[] = []
  const batches: ReportEntry[] = []
  for (const entry of entries) {
    if (entry.kind === 'task') tasks.push(entry)
    else batches.push(entry)
  }
  return [...tasks.slice(-taskLimit), ...batches.slice(-batchLimit)]
}

/* 压缩结果:压缩后的队列与发生的合并次数 */
export interface CompressResult {
  queue: PendingHeartbeatEntry[]
  merged: number
}

/* 按队列位置做"相邻两条合并", 只合并到刚好不超过上限:
   整轮折半会为腾出几条位置牺牲掉大量心跳的原始时间戳(编码时长分布变粗), 故只合并必要的条数 */
export function compressPendingQueue(queue: readonly PendingHeartbeatEntry[], limit: number): CompressResult {
  if (queue.length <= limit) return { queue: [...queue], merged: 0 }
  const need = queue.length - limit
  const next: PendingHeartbeatEntry[] = []
  let merged = 0
  let index = 0
  while (index < queue.length) {
    const first = queue[index]
    if (first === undefined) break
    const second = queue[index + 1]
    if (merged < need && second !== undefined) {
      next.push(mergeAdjacentEntries(first, second))
      merged += 1
      index += 2
      continue
    }
    next.push(first)
    index += 1
  }
  return { queue: next, merged }
}

/* 窗口归并结果: 合并后的队列与被并入其它条目的旧条目(键从队列消失, 需登记墓碑防复活) */
export interface CoalesceResult {
  queue: PendingHeartbeatEntry[]
  retired: PendingHeartbeatEntry[]
}

/* 按 (entity, type, category, project, branch) 身份分组做滑动窗口归并:
   同一身份的时间排序后, 每批自首条起窗口内严格小于 windowMs 的条目累加进首条(保留首条时间),
   超出窗口才另起一条. 用于启动恢复/共享视图合并与压测; 运行期入队走引擎的逐条查找入口 */
export function coalescePendingQueue(entries: readonly PendingHeartbeatEntry[], windowMs: number = HEARTBEAT_WINDOW_MS): CoalesceResult {
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000))
  const groups = new Map<string, PendingHeartbeatEntry[]>()
  for (const entry of entries) {
    const key = heartbeatWindowKeyOf(entry)
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [entry])
    else list.push(entry)
  }
  const merged: PendingHeartbeatEntry[] = []
  const retired: PendingHeartbeatEntry[] = []
  for (const list of groups.values()) {
    const sorted = [...list].sort((a, b) => a.heartbeat.time - b.heartbeat.time || a.enqueuedAt - b.enqueuedAt)
    let current: PendingHeartbeatEntry | undefined
    let bucketStart = 0
    for (const item of sorted) {
      if (current !== undefined && item.heartbeat.time - bucketStart < windowSeconds) {
        const itemKey = heartbeatMergeKeyOf(item)
        current = mergeSameIdentity(current, item)
        if (heartbeatMergeKeyOf(current) !== itemKey) retired.push(item)
      } else {
        if (current !== undefined) merged.push(current)
        current = item
        bucketStart = item.heartbeat.time
      }
    }
    if (current !== undefined) merged.push(current)
  }
  merged.sort((a, b) => a.heartbeat.time - b.heartbeat.time || a.enqueuedAt - b.enqueuedAt)
  return { queue: merged, retired }
}
