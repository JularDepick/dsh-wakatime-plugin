/*
 * 本地数据文件的多进程合并
 * 作者: JularDepick
 *
 * 合并模型:以磁盘内容为基底, 叠加本进程相对"上次落盘基线"的增量.
 * - 累计量: 磁盘值 + max(0, 内存值 - 基线值), 两侧增量都不丢;
 * - 队列/失败/记录: 按标识合并, 本进程新增的追加, 本进程删除的(基线有而内存没有)移除,
 *   同键条目以内存侧为准(尝试次数与记录状态只在本进程内存里推进);
 * - 云端快照: 取 syncedAt 较新者, 但本进程主动清空(基线有值而内存为空)时以清空为准,
 *   否则换账号后的作废动作会被磁盘上的旧快照复活;
 * - 更新时间: 取最大值.
 */

import { EVENT_DEDUPE_SESSION_LIMIT, FAILED_TASK_LIMIT, PENDING_QUEUE_LIMIT, RETIRED_TOMBSTONE_TTL_MS, STORE_FILE_VERSION } from '../constants'
import { compressPendingQueue, mergeSameIdentity, trimReportLog } from '../heartbeat/compress'
import type { Heartbeat, PendingHeartbeatEntry, ReportEntry } from '../heartbeat'
import type { StatsTotals } from '../stats'
import { heartbeatMergeKeyOf } from '../heartbeat/identity'
import type { StoreFile } from './types'

/* 累计量字段键(与 StatsTotals 一致) */
const TOTAL_KEYS = [
  'heartbeats', 'toolCalls', 'userMessages', 'inputTokens', 'outputTokens',
  'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'promptChars',
  'promptTokens', 'thinkingMs',
] as const satisfies readonly (keyof StatsTotals)[]

/* 列表合并选项: 上限、超限时的压缩手段、被丢弃条数的通知, 以及同键条目相遇时的归并手段;
   mergeWithBaseline 用于队列这类带可加计数的列表: 同键同时存在于磁盘与内存时,
   按 disk + max(0, memory - baseline) 叠加本进程尚未落盘的增量, 而不是让内存旧视图覆盖磁盘新值 */
interface MergeListOptions<T> {
  limit?: number
  compress?: (items: readonly T[]) => T[]
  onDrop?: (count: number) => void
  merge?: (left: T, right: T) => T
  mergeWithBaseline?: (diskItem: T, memoryItem: T, baselineItem: T | undefined) => T
}

/* 按标识合并列表: 以磁盘为基底, 叠加本进程相对基线的改动(新增 / 删除 / 同键更新);
   删除由"基线里有、内存里已没有"表达 —— 推送成功出队与手动重试移出失败列表都走这条,
   缺了它已上报的心跳会在落盘时被磁盘版本复活, 重启后重复上报;
   同键条目以内存侧为准(尝试次数递增、上报记录由失败翻成已重试都只发生在内存);
   超出上限时若提供压缩手段则先压缩(待发送队列靠它保留最旧的未上报心跳),
   否则才截断尾部, 并把丢弃条数通知出去 */
function mergeList<T>(
  disk: readonly T[],
  memory: readonly T[],
  baseline: readonly T[],
  keyOf: (item: T) => string,
  options: MergeListOptions<T> = {},
): T[] {
  const { limit, compress, onDrop, merge, mergeWithBaseline } = options
  /* 内存侧同键先归并(队列按计数相加), 否则同键条目只会留下最后一个 */
  const liveByKey = new Map<string, T>()
  for (const item of memory) {
    const key = keyOf(item)
    const existing = liveByKey.get(key)
    liveByKey.set(key, existing === undefined || merge === undefined ? item : merge(existing, item))
  }
  /* 磁盘侧同键先去重: 旧版本写下的同毫秒重复心跳各带自己的计数, 原样保留会被当成不同心跳重复上报.
     去重只在磁盘侧内部做, 不与内存侧相加: 内存侧已经是同一批心跳的合并结果, 再叠加会翻倍 */
  const diskByKey = new Map<string, T>()
  for (const item of disk) {
    const key = keyOf(item)
    const existing = diskByKey.get(key)
    if (existing === undefined) diskByKey.set(key, item)
    else if (merge !== undefined) diskByKey.set(key, merge(existing, item))
  }
  const baselineByKey = new Map<string, T>()
  for (const item of baseline) {
    const key = keyOf(item)
    const existing = baselineByKey.get(key)
    baselineByKey.set(key, existing === undefined || merge === undefined ? item : merge(existing, item))
  }
  const baseKeys = new Set(baselineByKey.keys())
  const removed = new Set([...baseKeys].filter((key) => !liveByKey.has(key)))
  const known = new Set<string>()
  let result: T[] = []
  for (const [key, item] of diskByKey) {
    if (removed.has(key)) continue
    const live = liveByKey.get(key)
    if (live === undefined) result.push(item)
    else if (mergeWithBaseline !== undefined) result.push(mergeWithBaseline(item, live, baselineByKey.get(key)))
    else result.push(live)
    known.add(key)
  }
  /* 追加本进程新增的条目: 只以"磁盘上有没有"为判据.
     若再要求"不在基线里", 磁盘侧压缩(相邻两条合并会把后一条的键吃掉)或超限截断
     就会让本进程仍在内存里的条目永远写不回去 */
  for (const item of memory) {
    const key = keyOf(item)
    if (known.has(key)) continue
    result.push(item)
    known.add(key)
  }
  if (limit === undefined || result.length <= limit) return result
  /* 有压缩手段时先压缩: 压缩把相邻两条并成一条, 不丢最旧的待发心跳 */
  if (compress !== undefined) result = compress(result)
  if (result.length <= limit) return result
  onDrop?.(result.length - limit)
  return result.slice(-limit)
}

/* 累计量合并: 磁盘值 + 本进程增量(基线为空时按 0 处理) */
function mergeStats(disk: StatsTotals | undefined, memory: StatsTotals | undefined, baseline: StatsTotals | undefined): StatsTotals {
  const totals = {} as StatsTotals
  for (const key of TOTAL_KEYS) {
    const diskValue = disk?.[key] ?? 0
    const delta = (memory?.[key] ?? 0) - (baseline?.[key] ?? 0)
    totals[key] = Math.max(0, diskValue + Math.max(0, delta))
  }
  return totals
}

/* 云端快照: 取同步时刻较新者; 本进程主动清空(基线仍有值而内存已空)时以清空为准,
   否则换账号后作废动作会在落盘合并里被磁盘旧快照复活 */
function mergeCloud(
  disk: StoreFile['cloud'],
  memory: StoreFile['cloud'],
  baseline: StoreFile['cloud'],
): StoreFile['cloud'] {
  if (!memory) {
    if (baseline) return null
    return disk
  }
  if (!disk) return memory
  return memory.syncedAt >= disk.syncedAt ? memory : disk
}

/* 合并墓碑表: 取各侧较晚的退役时刻, 丢弃超过保留期的旧墓碑(避免无限增长) */
function mergeRetired(sides: readonly (Record<string, number> | undefined)[]): Record<string, number> {
  const cutoff = Date.now() - RETIRED_TOMBSTONE_TTL_MS
  const result: Record<string, number> = {}
  for (const side of sides) {
    if (side === undefined) continue
    for (const [key, stamp] of Object.entries(side)) {
      if (typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp <= cutoff) continue
      const existing = result[key]
      if (existing === undefined || stamp > existing) result[key] = stamp
    }
  }
  return result
}

/* 队列可加计数: 合并同键条目时只对这些字段叠加本进程增量 */
const QUEUE_COUNTER_FIELDS = ['ai_input_tokens', 'ai_output_tokens', 'ai_prompt_length', 'ai_line_changes', 'ai_cached_input_tokens'] as const

/* 同键队列条目的跨进程合并: 以磁盘为基底, 叠加本进程相对上次落盘基线的正向增量.
   基线缺失(例如本进程刚吸收共享视图还未落盘)时以 min(disk, memory) 作为已落盘部分,
   仅把内存超过磁盘的部分视为本进程新增量; 尝试次数/发送次数取较大值, 退避时刻取较晚者 */
function mergeQueueEntry(
  disk: PendingHeartbeatEntry,
  memory: PendingHeartbeatEntry,
  baseline: PendingHeartbeatEntry | undefined,
): PendingHeartbeatEntry {
  const heartbeat: Heartbeat = { ...disk.heartbeat }
  for (const field of QUEUE_COUNTER_FIELDS) {
    const diskValue = disk.heartbeat[field] ?? 0
    const memoryValue = memory.heartbeat[field] ?? 0
    const baselineValue = baseline === undefined
      ? Math.min(diskValue, memoryValue)
      : baseline.heartbeat[field] ?? 0
    const delta = Math.max(0, memoryValue - baselineValue)
    const total = diskValue + delta
    if (disk.heartbeat[field] !== undefined || memory.heartbeat[field] !== undefined) heartbeat[field] = total
  }
  const laterDefined = (left: number | undefined, right: number | undefined): number | undefined => {
    if (left === undefined) return right
    if (right === undefined) return left
    return Math.max(left, right)
  }
  /* 手动重试重置: 内存的 resetAt 比基线新表示本进程刚显式清零, 即使内存 attempts 更小也必须以内存为准;
     磁盘有更新 resetAt 时以磁盘为准; 否则按既有的保守合并规则叠加. */
  const memoryResetAt = memory.resetAt
  const baselineResetAt = baseline?.resetAt
  const diskResetAt = disk.resetAt
  const memoryHasNewReset = memoryResetAt !== undefined
    && (baselineResetAt === undefined || memoryResetAt > baselineResetAt)
  const diskHasNewerReset = diskResetAt !== undefined
    && (memoryResetAt === undefined || diskResetAt > memoryResetAt)
  let attempts: number
  let retryAt: number | undefined
  let unknownAt: number | undefined
  if (memoryHasNewReset) {
    attempts = memory.attempts
    retryAt = memory.retryAt
    unknownAt = memory.unknownAt
  } else if (diskHasNewerReset) {
    attempts = disk.attempts
    retryAt = disk.retryAt
    unknownAt = disk.unknownAt
  } else {
    attempts = Math.max(disk.attempts, memory.attempts, baseline?.attempts ?? 0)
    retryAt = laterDefined(disk.retryAt, memory.retryAt)
    unknownAt = laterDefined(disk.unknownAt, memory.unknownAt)
  }
  const resetAt = laterDefined(diskResetAt, memoryResetAt)
  const sendCount = Math.max(disk.sendCount ?? 0, memory.sendCount ?? 0)
  const origin = disk.origin === 'shared' || memory.origin === 'shared' || baseline?.origin === 'shared' ? 'shared' as const : undefined
  return {
    heartbeat,
    enqueuedAt: Math.min(disk.enqueuedAt, memory.enqueuedAt),
    attempts,
    ...(sendCount > 0 ? { sendCount } : {}),
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(unknownAt === undefined ? {} : { unknownAt }),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(origin === undefined ? {} : { origin }),
  }
}

/* 事件水位合并: 同一会话取各侧最大序号, 控制会话数量上限 */
function mergeEventWatermarks(sides: readonly (Record<string, number> | undefined)[]): Record<string, number> {
  const merged: Record<string, number> = {}
  for (const side of sides) {
    if (side === undefined) continue
    for (const [key, seq] of Object.entries(side)) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
      const existing = merged[key]
      if (existing === undefined || seq > existing) {
        delete merged[key]
        merged[key] = seq
      }
    }
  }
  const keys = Object.keys(merged)
  if (keys.length <= EVENT_DEDUPE_SESSION_LIMIT) return merged
  const bounded: Record<string, number> = {}
  for (const key of keys.slice(-EVENT_DEDUPE_SESSION_LIMIT)) bounded[key] = merged[key] as number
  return bounded
}

/* 合并整个数据文件: disk 为磁盘现值, memory 为本进程内存, baseline 为本进程上次落盘的内容 */
export function mergeStore(disk: StoreFile, memory: StoreFile, baseline: StoreFile, onDrop?: (scope: string, count: number) => void): StoreFile {
  /* 待发送队列超限时先压缩(相邻两条合并, 保留最旧的未上报心跳),
     压缩后仍超限才截断, 并告知丢弃条数; 失败列表与上报记录超限时只保留最近若干条 */
  const queueDrop = (count: number) => onDrop?.('queue', count)
  const failedDrop = (count: number) => onDrop?.('failed', count)
  const reportDrop = (count: number) => onDrop?.('report', count)
  /* 上报记录: 任务行与批次行各按自己的上限截断(任务行是重试入口, 不能被批次行挤掉),
     先按 id 合并再分类截断, 被丢弃的条数仍按原有口径通知出去 */
  /* 任务行的 retried 状态单调胜出: 旧 profile 的 failed 快照不能把已重试状态回退 */
  const mergeReportEntry = (left: ReportEntry, right: ReportEntry): ReportEntry => {
    if (left.state === 'retried' && right.state !== 'retried') return { ...left }
    if (right.state === 'retried' && left.state !== 'retried') return { ...right }
    return { ...right }
  }
  const reportMerged = mergeList(disk.pending.report, memory.pending.report, baseline.pending.report, (item) => item.id, {
    merge: mergeReportEntry,
    mergeWithBaseline: (diskItem, memoryItem) => mergeReportEntry(diskItem, memoryItem),
  })
  const report = trimReportLog(reportMerged)
  if (report.length < reportMerged.length) reportDrop(reportMerged.length - report.length)
  /* 墓碑(已送达/被窗口归并或压缩掉的旧键): 任何一侧的陈旧队列视图都不能把这些键再写回队列 */
  const retired = mergeRetired([disk.retired, memory.retired, baseline.retired])
  /* 失败任务 id 墓碑: 已重试/已淘汰的失败任务不能被其它 profile 的陈旧失败列表插回 */
  const failedRetired = mergeRetired([disk.failedRetired, memory.failedRetired, baseline.failedRetired])
  /* 墓碑只淘汰退役时刻及之前入队的旧副本; 同键同秒的新心跳(enqueuedAt 严格晚于退役时刻)必须保留 */
  const isRetired = (entry: PendingHeartbeatEntry): boolean => {
    const stamp = retired[heartbeatMergeKeyOf(entry)]
    return typeof stamp === 'number' && entry.enqueuedAt <= stamp
  }
  const diskQueue = disk.pending.queue.filter((entry) => !isRetired(entry))
  const memoryQueue = memory.pending.queue.filter((entry) => !isRetired(entry))
  /* 磁盘+内存合并后若仍超过队列上限会做相邻压缩: 被并掉的旧键同步登记墓碑,
     否则其它 profile 的陈旧副本或重启后的旧盘可能把已压缩/已送达条目复活 */
  const compressedAway: PendingHeartbeatEntry[] = []
  const queue = mergeList(diskQueue, memoryQueue, baseline.pending.queue, heartbeatMergeKeyOf, {
    limit: PENDING_QUEUE_LIMIT,
    compress: (items) => {
      const before = [...items]
      const result = compressPendingQueue(items, PENDING_QUEUE_LIMIT).queue
      const kept = new Set(result.map(heartbeatMergeKeyOf))
      for (const entry of before) {
        if (!kept.has(heartbeatMergeKeyOf(entry))) compressedAway.push(entry)
      }
      return result
    },
    onDrop: queueDrop,
    merge: mergeSameIdentity,
    mergeWithBaseline: mergeQueueEntry,
  })
  const compressedAt = Date.now()
  for (const entry of compressedAway) {
    const key = heartbeatMergeKeyOf(entry)
    retired[key] = Math.max(retired[key] ?? 0, compressedAt)
  }
  /* 失败列表先按任务 id 墓碑过滤, 再按 id 合并; 超限截掉的旧任务同时登记墓碑,
     否则旧进程残留的快照会把它们插回尾部并挤掉更新的失败行 */
  const failedMerged = mergeList(
    disk.pending.failed.filter((task) => failedRetired[task.id] === undefined),
    memory.pending.failed.filter((task) => failedRetired[task.id] === undefined),
    baseline.pending.failed,
    (item) => item.id,
  )
  let failed = failedMerged
  if (failedMerged.length > FAILED_TASK_LIMIT) {
    const dropped = failedMerged.slice(0, failedMerged.length - FAILED_TASK_LIMIT)
    failed = failedMerged.slice(-FAILED_TASK_LIMIT)
    const droppedAt = Date.now()
    for (const task of dropped) failedRetired[task.id] = Math.max(failedRetired[task.id] ?? 0, droppedAt)
    failedDrop(dropped.length)
  }
  return {
    version: STORE_FILE_VERSION,
    updatedAt: Math.max(disk.updatedAt, memory.updatedAt),
    stats: mergeStats(disk.stats, memory.stats, baseline.stats),
    cloud: mergeCloud(disk.cloud, memory.cloud, baseline.cloud),
    retired,
    failedRetired,
    eventWatermarks: mergeEventWatermarks([disk.eventWatermarks, memory.eventWatermarks, baseline.eventWatermarks]),
    pending: {
      /* 与入队归并共用同一套键(身份 + 项目 + 分支): 用更宽的身份键会把跨项目/分支的同秒工具心跳并成一条 */
      queue,
      failed,
      report,
    },
  }
}

export type { PendingHeartbeatEntry }
