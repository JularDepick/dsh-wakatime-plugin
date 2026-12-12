/*
 * 会话数据读取(官方能力优先,自实现兜底)
 * 作者: JularDepick
 *
 * 采集面用到的每项数据都先走 dsh 官方已有的读取能力(0.2.2 起全部具备, 本插件的支持区间以它
 * 为下界):官方读取器随宿主升级同步维护,口径与宿主内部实现一致;官方读取器抛错或取不到值时,
 * 回退到本文件的自实现扫描(自实现方法保留不删除,仅作兜底,不再作为主路径):
 * - 首个输出 token 时刻: 官方 assistantStreamFirstTokenTime → 自实现按计时流打包
 *   规则(time0 + dt 前缀和)还原
 * - Token 用量: 官方 assistant/message.usage 字段 → 官方 lastAssistantStreamChunk
 *   (stream,'usage') → 自实现扫描原始 chunk 记录
 * - 提示词长度: 官方 session.deriveEventMessage(event)(含插件注册的消息投影)
 *   → 官方模块函数 deriveEventMessage(event) → 自实现直接读 event.data.content
 * - PTC 子调用: PTC 程序内的工具调用不走 tool/call, 而是 tool/ptc-dispatch
 *   (0.2.2 线的 PTC 执行器已声明该事件, 0.3.0 起默认预设启用 PTC), 该事件由
 *   本文件按结构化最小面收窄读取
 */

import type { AssistantStreamRecord, Message, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { assistantStreamFirstTokenTime, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ThrottleLogger } from '../log-throttle'
import { warnThrottled } from '../log-throttle'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'

/* 消息可见文本长度(提示词长度口径:所有 text 块字符数之和):
   自实现兜底口径,官方无对应工具函数 */
function contentTextLength(content: readonly { type: string }[]): number {
  let total = 0
  for (const block of content) {
    if (block.type === 'text' && 'text' in block) {
      total += String(block.text).length
    }
  }
  return total
}

/* 提示词长度:官方消息投影优先(会话实例方法,含插件注册的消息投影),
   其次官方模块函数(不含投影),最后自实现直接读事件内容 */
export function readPromptLength(session: Session, event: SessionEvent<'user/message'>): number {
  try {
    const projected = session.deriveEventMessage(event)
    if (projected !== null) return contentTextLength(projected.content)
  } catch {
    /* 官方投影在事件异常或投影缺失时可能抛错:降级下一层 */
  }
  try {
    const derived: Message | null = deriveEventMessage(event)
    if (derived !== null) return contentTextLength(derived.content)
  } catch {
    /* 同上 */
  }
  /* 最后一层兜底:content 不是数组时返回 0, 而不是把异常抛回分发链 */
  const content: unknown = event.data.content
  return Array.isArray(content) ? contentTextLength(content as readonly { type: string }[]) : 0
}

/* PTC 子调用: PTC 程序内的工具调用不落 tool/call, 而是 tool/ptc-dispatch 与
   tool/ptc-dispatch-start; 事件的类型与载荷由 PTC 工具注册表/执行器包声明并合并进
   事件集合(0.2.2 线已有, 0.3.0 起默认预设启用 PTC), 本插件不依赖该包,
   故按结构化最小面收窄读取 */
export interface PtcDispatch {
  /* 被调工具名(作为调试心跳的实体名) */
  name: string
}

/* 读一条 PTC 子调用事件: 非该类型时返回 undefined; 是该类型但载荷形状不认识时
   留一条节流告警(否则"宿主改了事件形状"与"这次会话没用工具"在日志与界面上不可区分) */
export function readPtcDispatch(event: SessionEvent, logger?: ThrottleLogger): PtcDispatch | undefined {
  const type = (event as unknown as { type: string }).type
  if (type !== 'tool/ptc-dispatch') {
    /* 以 tool/ptc- 开头却不是已知事件: 宿主把子调用改到别的事件名时, PTC 活动会整体漏记.
       留一条节流告警, 免得和"这次会话没调工具"混为一谈(start 事件属正常配对, 不在此列) */
    if (type !== 'tool/ptc-dispatch-start' && type.startsWith('tool/ptc-')) {
      warnThrottled(logger, 'ptc-unknown-' + type, '[wakatime] unknown PTC event ' + type + '; its sub-calls are not counted')
    }
    return undefined
  }
  const data = (event as unknown as { data?: { name?: unknown } }).data
  const name = data?.name
  if (typeof name === 'string' && name !== '') return { name }
  warnThrottled(logger, 'ptc-shape', '[wakatime] tool/ptc-dispatch payload has no usable name; skipping this sub-call')
  return undefined
}

/* Token 用量:官方事件字段(适配器上报的权威口径,官方文档明确无独立 usage 事件)
   优先,其次官方计时流读取器,最后自实现扫描计时流里的原始 usage 分片.
   三条路径的结果都过一次归约: 事件的 data 只经 JSON 形状校验, usage 的字段类型不是
   运行期保证, 非数值一旦进入累计量会做字符串相加(0 + "123"), 落盘后整列归零,
   同一份值还会让服务端按 400 拒绝并堆出失败任务 */
export function readUsage(event: SessionEvent<'assistant/message'>, logger?: ThrottleLogger): TokenUsage | undefined {
  if (event.data.usage !== undefined) return normalizeUsage(event.data.usage, logger)
  try {
    const fromStream = lastAssistantStreamChunk(event.data.stream, 'usage')
    if (fromStream !== undefined) return normalizeUsage(fromStream.usage, logger)
  } catch {
    /* 官方读取器对异常记录抛错:降级自实现 */
  }
  /* 三条路径都取不到 usage 是正常情形(适配器未上报时官方就省略该字段):
     直接返回 undefined, 不能走归约告警, 否则每条无 usage 的消息都会刷一条"形状异常" */
  const fallback = readUsageFallback(event.data.stream)
  return fallback === undefined ? undefined : normalizeUsage(fallback, logger)
}

/* 自实现兜底:直接扫描原始 chunk 记录,取最后一个 usage 分片 */
function readUsageFallback(stream: readonly AssistantStreamRecord[]): TokenUsage | undefined {
  try {
    let usage: TokenUsage | undefined
    for (const record of stream) {
      if (record.type === 'chunk' && record.chunk.type === 'usage') usage = record.chunk.usage
    }
    return usage
  } catch {
    /* stream 形状异常(旧日志或第三方事件)时不再抛: 丢一次用量比丢整条心跳好 */
    return undefined
  }
}

/* 单字段归约: 非负安全整数原样保留, 其余丢弃(必填项记 0).
   不用 Number.isFinite 单独判定: 1e21 与 1.5 这类值虽有限, 但序列化成 1e+21 后会被服务端按 400 拒绝,
   反而让整条心跳落入终态失败列表 */
function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/* Token 用量归约:必填的输入/输出缺失或非法记 0, 可选计数字段非法时直接丢弃;
   出现任何丢弃时留一条节流告警, 便于定位上游适配器 */
export function normalizeUsage(raw: unknown, logger?: ThrottleLogger): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) {
    warnThrottled(logger, 'usage-shape', '[wakatime] assistant usage is not an object; token counts ignored')
    return undefined
  }
  const record = raw as Record<string, unknown>
  const inputTokens = readCount(record.inputTokens)
  const outputTokens = readCount(record.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) {
    warnThrottled(logger, 'usage-required', '[wakatime] assistant usage has a non-numeric input/output count; the invalid side is counted as 0')
  }
  const usage: TokenUsage = {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
  }
  const optional: Array<['totalTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens', string]> = [
    ['totalTokens', 'totalTokens'],
    ['cacheReadTokens', 'cacheReadTokens'],
    ['cacheWriteTokens', 'cacheWriteTokens'],
    ['reasoningTokens', 'reasoningTokens'],
  ]
  for (const [field, label] of optional) {
    const value = readCount(record[field])
    if (value !== undefined) usage[field] = value
    else if (record[field] !== undefined) {
      warnThrottled(logger, 'usage-' + label, '[wakatime] assistant usage field ' + label + ' is not a finite non-negative number; it is dropped')
    }
  }
  return usage
}

/* 首个输出 token 时刻:官方读取器优先,自实现扫描兜底 */
export function readFirstTokenTime(stream: readonly AssistantStreamRecord[]): number | undefined {
  try {
    const time = assistantStreamFirstTokenTime(stream)
    if (time !== undefined) return time
  } catch {
    /* 官方读取器校验记录失败时抛错:降级自实现 */
  }
  return firstTokenTimeFallback(stream)
}

/* 自实现兜底:按计时流打包规则还原首个 token 成员时刻.
   刻意不复用官方 isTokenDelta:兜底路径必须独立于可能失败的官方读取器 */
function firstTokenTimeFallback(stream: readonly AssistantStreamRecord[]): number | undefined {
  try {
    return firstTokenTimeFallbackScan(stream)
  } catch {
    /* 计时流形状异常时返回 undefined: 丢一次思考时长, 不影响该条心跳入队 */
    return undefined
  }
}

/* 兜底扫描本体(按计时流打包规则还原首个 token 时刻) */
function firstTokenTimeFallbackScan(stream: readonly AssistantStreamRecord[]): number | undefined {
  for (const record of stream) {
    if (record.type === 'chunk') {
      if (isTokenDeltaFallback(record.chunk)) return record.time
      continue
    }
    /* 带名字的 tool-call 打包段从其首成员起算(与官方口径一致) */
    if (record.type === 'tool-call-chunks' && record.name !== undefined) return record.time0
    const fragments = record.type === 'tool-call-chunks' ? record.args : record.texts
    let time = record.time0
    for (let index = 0; index < fragments.length; index += 1) {
      if (index > 0) time += record.dt[index - 1] ?? 0
      const fragment = fragments[index]
      if (fragment === undefined) continue
      if (fragment !== '') return time
    }
  }
  return undefined
}

/* 自实现兜底:判定单个分片是否承载首个输出 token(口径与官方 isTokenDelta 对齐:
   非空文本/推理片段,或带名字、非空参数的 tool-call 片段) */
function isTokenDeltaFallback(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text !== ''
    case 'tool-call-delta':
      return chunk.argumentsDelta !== '' || chunk.name !== undefined
    default:
      return false
  }
}
