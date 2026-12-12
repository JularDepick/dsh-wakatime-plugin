/*
 * 日志节流
 * 作者: JularDepick
 *
 * 长会话或持续失败时, 同一类告警只保留窗口内第一条, 避免刷屏淹没真正的新信号.
 * 调用方可传任意 logger(只用到 warn); 未传时静默.
 */

/* 只依赖最小面: 宿主 logger 的 warn */
export interface ThrottleLogger {
  warn?: (message: string) => void
}

/* 同一 key 的告警窗口(毫秒) */
export const WARN_THROTTLE_MS = 5 * 60 * 1000

const warnedAt = new Map<string, number>()

/* 记一条节流告警: 同一个 key 在窗口内只记第一条 */
export function warnThrottled(logger: ThrottleLogger | undefined, key: string, message: string): void {
  const warn = logger?.warn
  if (warn === undefined) return
  const now = Date.now()
  const last = warnedAt.get(key)
  if (last !== undefined && now - last < WARN_THROTTLE_MS) return
  warnedAt.set(key, now)
  warn(message)
}
