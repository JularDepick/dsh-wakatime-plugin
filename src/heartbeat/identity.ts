/*
 * 待发送队列条目身份
 * 作者: JularDepick
 *
 * 身份键由心跳自身的字段拼成(time + entity + type + category),用于跨进程合并与墓碑登记;
 * 跨秒窗口归并另见 heartbeatWindowKeyOf/withinHeartbeatWindow.
 * 单独成文件的原因: 心跳层与本地存储层都要用它, 放在任一侧都会形成循环依赖。
 */

import type { PendingHeartbeatEntry } from './types'

/* 队列条目标识: 心跳自身身份(时间 + 实体 + 类型 + 类别)在队列内唯一;
   同一秒内同一实体可能既发 AI 心跳又发工具心跳(类别不同), 键里不分类别会误判为同一条.
   跨进程合并与载入去重都用它, 改动会影响已落盘数据的判重口径 */
export function heartbeatKeyOf(entry: PendingHeartbeatEntry): string {
  const category = entry.heartbeat.category ?? ''
  return `${entry.heartbeat.time}|${entry.heartbeat.entity}|${entry.heartbeat.type}|${category}`
}

/* 持久化身份/墓碑键: 在身份键之上再加项目与分支.
   工具心跳实体已携带会话上下文, 同秒同名工具在不同项目下仍凭项目与分支区分归属 */
export function heartbeatMergeKeyOf(entry: PendingHeartbeatEntry): string {
  const project = entry.heartbeat.project ?? ''
  const branch = entry.heartbeat.branch ?? ''
  return `${heartbeatKeyOf(entry)}|${project}|${branch}`
}

/* 跨秒窗口归并的身份键: (entity, type, category, project, branch) 相同且在窗口内的心跳
   合并为一条并累加计数; 这里不含 time, 供滑动窗口判定与分组使用 */
export function heartbeatWindowKeyOf(entry: PendingHeartbeatEntry): string {
  const category = entry.heartbeat.category ?? ''
  const project = entry.heartbeat.project ?? ''
  const branch = entry.heartbeat.branch ?? ''
  return `${entry.heartbeat.entity}|${entry.heartbeat.type}|${category}|${project}|${branch}`
}

/* 两条心跳是否落在同一跨秒归并窗口: 身份键一致且时间差严格小于窗口秒数;
   保留较早那条的身份与时间, 窗口内后续心跳只累加增量字段 */
export function withinHeartbeatWindow(left: PendingHeartbeatEntry, right: PendingHeartbeatEntry, windowMs: number): boolean {
  if (heartbeatWindowKeyOf(left) !== heartbeatWindowKeyOf(right)) return false
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000))
  return Math.abs(left.heartbeat.time - right.heartbeat.time) < windowSeconds
}
