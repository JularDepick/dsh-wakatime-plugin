/*
 * 会话事件采集面类型定义
 * 作者: JularDepick
 */

import type { HeartbeatEngine } from '../heartbeat'
import type { ProjectDetector } from '../project'
import type { StatsTracker } from '../stats'
import type { EngineLogger } from '../heartbeat'

export interface CollectorOptions {
  heartbeat: HeartbeatEngine
  stats: StatsTracker
  project: ProjectDetector
  logger?: EngineLogger
  /* 同会话 AI 心跳聚合窗口(毫秒): 缺省 HEARTBEAT_WINDOW_MS, 回归脚本可覆写 */
  aggregationWindowMs?: number
  /* 启动时已有的会话事件水位(数据文件持久化值) */
  initialEventWatermarks?: Record<string, number>
  /* 某会话处理到新的最大事件序号时的回调(供写入持久化水位) */
  onEventSeq?: (sessionId: string, seq: number) => void
}