/*
 * 本地数据存储类型定义
 * 作者: JularDepick
 *
 * 0.4.0 起全插件只有一份本地数据: 战绩累计、云端快照、待发送队列、
 * 失败任务与上报记录, 与凭证无关(更换凭证不影响本地数据).
 */

import type { PendingHeartbeatState } from '../heartbeat'
import type { StatsTotals } from '../stats'
import type { CloudSummary } from '../sync'

/* 本地数据文件结构 */
export interface StoreFile {
  /* 结构版本(迁移判定用) */
  version: number
  /* 最后更新时刻(Unix 毫秒) */
  updatedAt: number
  /* 本地战绩累计量 */
  stats: StatsTotals
  /* 云端快照(summaries AI 聚合);未同步过为 null */
  cloud: CloudSummary | null
  /* 待发送队列、失败任务与上报记录 */
  pending: PendingHeartbeatState
  /* 已送达或被窗口归并/压缩掉的旧队列键墓碑(键 -> 退役时刻 Unix 毫秒),
     用于跨进程合并时阻止其它 profile 的陈旧视图把这些条目写回队列 */
  retired: Record<string, number>
  /* 已重试/被超限淘汰的失败任务 id 墓碑(任务 id -> 退役时刻 Unix 毫秒),
     阻止其它 profile 的陈旧失败列表把已处理的失败任务插回; 旧文件缺省该字段时按空对象处理 */
  failedRetired?: Record<string, number>
  /* 各会话已处理过的最大事件序号(会话 id -> event.seq): 跨插件重载/进程重启去重,
     旧数据文件缺省该字段时按空对象归一化 */
  eventWatermarks: Record<string, number>
}
