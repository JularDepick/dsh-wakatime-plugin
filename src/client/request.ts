/*
 * 浏览器端请求超时与取消封装
 * 作者: JularDepick
 *
 * 所有接口请求都经这里统一加超时: 网络挂起时在途状态可以按期释放;
 * 调用方传入 signal 时(卸载或代次失效)会立即取消底层 fetch.
 */

/** 普通接口的请求超时 */
export const REQUEST_TIMEOUT_MS = 15_000
/** 云端同步需要访问 WakaTime, 留出更宽的超时 */
export const SYNC_TIMEOUT_MS = 30_000

/** 请求超过时限: 与普通网络失败区分, 由界面映射为本地化超时提示 */
export class RequestTimeoutError extends Error {
  constructor() {
    super('timeout')
    this.name = 'RequestTimeoutError'
  }
}

/** 调用方主动取消(卸载或新请求取代旧请求): 回调应直接忽略 */
export class RequestAbortedError extends Error {
  constructor() {
    super('aborted')
    this.name = 'RequestAbortedError'
  }
}

export function isRequestTimeout(error: unknown): error is RequestTimeoutError {
  return error instanceof RequestTimeoutError
}

export function isRequestAborted(error: unknown): error is RequestAbortedError {
  return error instanceof RequestAbortedError
}

/** 从 HTTP 失败中提取状态码: 只有这种技术细节可以安全展示 */
export function httpStatus(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : ''
  const matched = /^HTTP (\d{3})$/.exec(message)
  return matched?.[1]
}

/**
 * 给一段异步请求加超时与外部取消.
 * @param run - 收到内部取消信号后执行的请求(需把 signal 传给 fetch 及后续 body 读取).
 * @param options - timeoutMs 超时毫秒数, signal 外部取消信号.
 * @returns run 的结果; 超时抛 RequestTimeoutError, 外部取消抛 RequestAbortedError.
 */
export function requestWithTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const controller = new AbortController()
  const external = options.signal
  let timedOut = false
  const onAbort = (): void => { controller.abort() }
  if (external !== undefined) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs ?? REQUEST_TIMEOUT_MS)
  return Promise.resolve()
    .then(() => run(controller.signal))
    .catch((error: unknown) => {
      if (timedOut) throw new RequestTimeoutError()
      if (external?.aborted === true) throw new RequestAbortedError()
      throw error
    })
    .finally(() => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    })
}
