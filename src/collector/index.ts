/*
 * 会话事件采集面实现
 * 作者: JularDepick
 *
 * 监听 session/event:
 * - 入口按 (session.id, event.seq) 去重: 宿主重放同一事件不会重复累计或再次生成心跳
 * - user/message:记录提示词长度与 Token 估算(计入会话战绩)
 * - step/start + assistant/message(携带计时流 stream):fold 每步思考时长
 *   (步骤开始 → 首个输出 token)
 * - assistant/message: 每条消息立即以所在窗口(默认 120 秒)的固定心跳时间入队并带 notBefore=窗口结束,
 *   同窗口增量由引擎归并计数、到期后才发送; 心跳即刻进入持久队列保证崩溃可恢复; 本地战绩仍按每条消息累计
 * - tool/call:以调试类别入队轻量心跳, 实体携带会话上下文(tool:<工具名>@<会话id>)
 * - tool/ptc-dispatch(PTC 模式):PTC 程序内的工具调用按同一口径入队调试心跳
 * 心跳一律入队本地缓冲,由定时器批量上报(不事件即发).
 * 每项数据都经 readers.ts 读取:官方能力优先, 自实现兜底(见该文件说明).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  EVENT_DEDUPE_SESSION_LIMIT,
  HEARTBEAT_CATEGORY_AI,
  HEARTBEAT_CATEGORY_TOOL,
  HEARTBEAT_WINDOW_MS,
  PROMPT_TOKEN_ESTIMATE_DIVISOR,
  STEP_TIMING_LIMIT,
  STEP_TIMING_MAX_AGE_MS,
} from '../constants'
import type { Heartbeat } from '../heartbeat'
import { machineName, userAgent } from '../useragent'
import { readFirstTokenTime, readPromptLength, readPtcDispatch, readUsage } from './readers'
import { warnThrottled } from '../log-throttle'
import type { CollectorOptions } from './types'

/* 提示词 Token 估算:字符数 ÷ 系数(官方无 tokenizer 与估算能力,恒为自实现口径) */
function estimateTokens(chars: number): number {
  return Math.round(chars / PROMPT_TOKEN_ESTIMATE_DIVISOR)
}

/* 一步的思考计时:步骤开始时刻(首 token 时刻改由 assistant/message
   的计时流 stream 读取,见 assistantStreamFirstTokenTime) */
interface StepTiming {
  stepStartTime: number | null
}

/* 会话级 AI 心跳聚合窗口元数据: 窗口内每条消息的增量立即可入队并带 notBefore 窗口结束时刻,
   队列层按同身份同时间窗口合并计数; 不再依赖采集面内存定时器, 崩溃重启后未到期心跳仍在持久队列中 */
interface AiAggregationWindow {
  /* 窗口起点(第一条消息的时分秒毫秒) */
  windowStart: number
  /* 聚合条目的心跳时间(固定为窗口首条消息取整到秒) */
  time: number
}

/* 会话 id + turn/step 组合键 */
function stepKey(sessionId: string, turn: number, step: number): string {
  return `${sessionId}\u0000${turn}\u0000${step}`
}

/* 是否为真人提示词: 官方消息来源可合并扩展, 未知来源按用户消息处理(不丢真实提示词) */
function isUserAuthored(message: { source?: { kind?: unknown } }): boolean {
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

export class SessionEventCollector {
  private readonly options: CollectorOptions
  /* 各会话最近一次提示词长度(字符):供战绩累计口径使用 */
  private readonly promptLengths = new Map<string, number>()
  /* 各会话待上报的提示词字符数:官方 ai_prompt_length 的口径是"自上次心跳以来新增的字符数",
     故一个 turn 的多条 assistant 心跳只在首条携带一次增量,避免同一提示词被重复累加 */
  private readonly pendingPromptChars = new Map<string, number>()
  /* 各会话进行中的步骤计时 */
  private readonly stepTimings = new Map<string, StepTiming>()
  /* 各会话进行中的 AI 心跳聚合窗口元数据(心跳增量已实时入队并由引擎按窗口合并) */
  private readonly aiWindows = new Map<string, AiAggregationWindow>()
  /* 已处理事件水位: 会话 id -> 已处理过的最大 event.seq(跨重载/重启由数据文件持久化, 按最近活跃序淘汰会话) */
  private readonly eventHighWater = new Map<string, number>()

  constructor(options: CollectorOptions) {
    this.options = options
    if (options.initialEventWatermarks !== undefined) this.seedEventWatermarks(options.initialEventWatermarks)
  }

  /* 当前聚合窗口长度(毫秒): 缺省 120 秒, 回归脚本可覆写 */
  private get aggregationWindowMs(): number {
    return this.options.aggregationWindowMs ?? HEARTBEAT_WINDOW_MS
  }

  /* 会话级映射上限:长会话累计不会无限增长(与步骤计时同一上限,超限淘汰最旧) */
  private trimSessions(map: Map<string, number>): void {
    while (map.size > STEP_TIMING_LIMIT) {
      const oldest = map.keys().next().value
      if (oldest === undefined) return
      map.delete(oldest)
    }
  }

  /* 注册事件监听;卸载时由框架自动移除. 聚合心跳已实时代理入队, 由引擎按 notBefore 到期发送 */
  attach(ctx: Context): void {
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.handle(session, event)
    })
  }

  /* 卸载前清理采集侧窗口元数据(心跳增量已在引擎队列中, 无需再冲刷; 保留方法供装配处调用) */
  flushPending(): void {
    this.aiWindows.clear()
  }

  /* 事件序号读取: 缺 seq 的非标准事件返回 undefined(不去重, 照常处理) */
  private eventSeqOf(event: SessionEvent): number | undefined {
    const seq = (event as { seq?: unknown }).seq
    return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
  }

  /* 事件去重检查: 同一会话的 event.seq 单调递增, 已处理过的高水位及以下序号直接忽略.
     只检查不推进水位: dispatch 成功后才记录新水位, 处理抛错的事件可在重放时重试 */
  private isDuplicateEvent(session: Session, seq: number): boolean {
    const last = this.eventHighWater.get(session.id)
    return last !== undefined && seq <= last
  }

  /* dispatch 成功后推进并持久化水位; 会话表超限按最近活跃序淘汰最旧的会话 */
  private recordProcessedEvent(session: Session, seq: number): void {
    this.eventHighWater.delete(session.id)
    this.eventHighWater.set(session.id, seq)
    while (this.eventHighWater.size > EVENT_DEDUPE_SESSION_LIMIT) {
      const oldestSession = this.eventHighWater.keys().next().value
      if (oldestSession === undefined) break
      this.eventHighWater.delete(oldestSession)
    }
    this.options.onEventSeq?.(session.id, seq)
  }

  /* 合并持久化的历史水位(启动载入后调用): 同会话取较大值, 不触发落盘回调 */
  seedEventWatermarks(watermarks: Record<string, number>): void {
    for (const [sessionId, seq] of Object.entries(watermarks)) {
      if (sessionId === '' || !Number.isSafeInteger(seq) || seq < 0) continue
      const existing = this.eventHighWater.get(sessionId)
      if (existing !== undefined && seq <= existing) continue
      this.eventHighWater.delete(sessionId)
      this.eventHighWater.set(sessionId, seq)
    }
    while (this.eventHighWater.size > EVENT_DEDUPE_SESSION_LIMIT) {
      const oldestSession = this.eventHighWater.keys().next().value
      if (oldestSession === undefined) break
      this.eventHighWater.delete(oldestSession)
    }
  }

  /* 当前内存中的事件水位快照(供装配处合并回存储) */
  eventWatermarks(): Record<string, number> {
    return Object.fromEntries(this.eventHighWater)
  }

  /* 工具心跳: 一次工具调用(含 PTC 子调用)记一次调用数并入队一条调试类别心跳.
     实体携带会话上下文(tool:<工具名>@<会话id>), 避免跨会话同名工具共享实体;
     工具名缺失(旧日志或第三方事件)时整条忽略, 不把 `tool:undefined` 发进用户报表 */
  private recordToolCall(session: Session, eventTime: number, toolName: string): void {
    if (typeof toolName !== 'string' || toolName === '') {
      warnThrottled(this.options.logger, 'tool-name', '[wakatime] tool event carries no usable tool name; skipping this call')
      return
    }
    this.options.stats.recordToolCall(session.id)
    /* 项目与分支采样基准:会话工作目录(缺省回退宿主进程 cwd) */
    const project = this.options.project.detect(session.header.cwd)
    const heartbeat: Heartbeat = {
      entity: `tool:${toolName}@${session.id}`,
      type: 'app',
      /* 官方字段是整数 UNIX 秒: 取整到秒, 与同账号取证写探测心跳的口径一致 */
      time: Math.floor(eventTime / 1000),
      category: HEARTBEAT_CATEGORY_TOOL,
      project: project.project,
      branch: project.branch,
      /* ai_session 与官方语义对齐: 使用真实会话 id(同一会话跨重启稳定) */
      ai_session: session.id,
      machine_name: machineName(),
      user_agent: userAgent(),
    }
    this.options.heartbeat.enqueue(heartbeat)
  }

  private handle(session: Session, event: SessionEvent): void {
    /* 采集面不能把异常抛回宿主的 session/event 分发链:
       旧格式恢复或第三方扩展事件都可能让读取器抛错, 一条坏事件不该中断其它监听者 */
    try {
      const seq = this.eventSeqOf(event)
      if (seq !== undefined && this.isDuplicateEvent(session, seq)) return
      this.dispatch(session, event)
      if (seq !== undefined) this.recordProcessedEvent(session, seq)
    } catch (error) {
      this.options.logger?.warn?.('[wakatime] failed to handle session event: ' + String(error))
    }
  }

  /* 把一条 assistant 消息的增量表示成一条同窗口心跳并立即交给引擎:
     第一条消息确定窗口时间, 之后同窗口消息携带相同时间/身份, 由引擎按窗口归并计数;
     每条都带 notBefore = 窗口结束时刻, 到期前不会发送; 因为一产生就进入持久待发队列,
     进程在窗口结束前被强杀后重启仍能恢复该窗口心跳, 不会因事件水位已推进而永久丢失 */
  private accumulateAiHeartbeat(session: Session, eventTime: number, project: { project: string; branch?: string }, usage: ReturnType<typeof readUsage>, promptChars: number): void {
    const windowMs = this.aggregationWindowMs
    let window = this.aiWindows.get(session.id)
    if (window !== undefined && eventTime - window.windowStart >= windowMs) {
      this.aiWindows.delete(session.id)
      window = undefined
    }
    if (window === undefined) {
      /* 窗口元数据数量有界: 超限淘汰最旧的会话窗口(该窗口心跳已在引擎队列中) */
      while (this.aiWindows.size >= STEP_TIMING_LIMIT) {
        const oldest = this.aiWindows.keys().next().value
        if (oldest === undefined) break
        this.aiWindows.delete(oldest)
      }
      window = { windowStart: eventTime, time: Math.floor(eventTime / 1000) }
      this.aiWindows.set(session.id, window)
    }
    const heartbeat: Heartbeat = {
      entity: session.id,
      type: 'app',
      /* 官方字段是整数 UNIX 秒: 小数秒既可能被服务端拒绝, 又让同秒同身份归并的键永不相等 */
      time: window.time,
      category: HEARTBEAT_CATEGORY_AI,
      project: project.project,
      branch: project.branch,
      ai_session: session.id,
      machine_name: machineName(),
      user_agent: userAgent(),
    }
    if (usage !== undefined) {
      heartbeat.ai_input_tokens = usage.inputTokens
      heartbeat.ai_output_tokens = usage.outputTokens
      /* 缓存命中 TOKEN(输入侧命中提示词缓存的量): 仅在适配器上报了该字段时携带 */
      if (usage.cacheReadTokens !== undefined) heartbeat.ai_cached_input_tokens = usage.cacheReadTokens
    }
    if (promptChars > 0) heartbeat.ai_prompt_length = promptChars
    this.options.heartbeat.enqueue(heartbeat, { notBefore: window.windowStart + windowMs })
  }

  private dispatch(session: Session, event: SessionEvent): void {
    switch (event.type) {
      case 'user/message': {
        /* 只统计真人提示词: user/message 同样承载 agent 注入的上下文(文件变更通知,
           子目录 AGENTS.md, skill 内容, cron 通知), 官方以 source.kind 区分,
           全算会让提示词字符与 Token 估算整体虚高 */
        if (!isUserAuthored(event.data)) break
        /* user/message 的 data 即 UserMessage 本体(经官方消息投影读取) */
        const promptLength = readPromptLength(session, event)
        this.promptLengths.set(session.id, promptLength)
        this.options.stats.recordUserMessage(session.id, promptLength, estimateTokens(promptLength))
        /* 增量登记: 由随后的首条 assistant 心跳带走(被中断的 turn 顺延到下一次心跳) */
        this.pendingPromptChars.set(session.id, (this.pendingPromptChars.get(session.id) ?? 0) + promptLength)
        this.trimSessions(this.promptLengths)
        this.trimSessions(this.pendingPromptChars)
        break
      }
      case 'step/start': {
        /* 打开该步计时:步骤开始时刻 */
        this.stepTimings.set(stepKey(session.id, event.data.turn, event.data.step), {
          stepStartTime: event.time,
        })
        /* 步骤被中断(无 assistant/message 结算)时不会自行清理: 先按龄淘汰已经不可能再结算的旧计时,
           再按上限淘汰最旧的; 直接按上限淘汰会把仍在进行中的步骤算掉, 思考时长静默丢失 */
        if (this.stepTimings.size > STEP_TIMING_LIMIT) {
          const now = Date.now()
          for (const [key, timing] of this.stepTimings) {
            const startedAt = timing.stepStartTime
            if (startedAt !== null && now - startedAt > STEP_TIMING_MAX_AGE_MS) this.stepTimings.delete(key)
          }
          while (this.stepTimings.size > STEP_TIMING_LIMIT) {
            const oldest = this.stepTimings.keys().next().value
            if (oldest === undefined) break
            this.stepTimings.delete(oldest)
          }
        }
        break
      }
      case 'assistant/message': {
        const usage = readUsage(event, this.options.logger)
        const promptLength = this.promptLengths.get(session.id) ?? 0
        this.options.stats.recordAssistant(session.id, usage, promptLength)
        /* 结算该步思考时长(首 token − 步骤开始):0.1.5 起 assistant/chunk
           事件移除,assistant/message 自带计时流 stream,首个输出 token 时刻
           经 readers 读取(官方读取器优先,自实现兜底) */
        const key = stepKey(session.id, event.data.turn, event.data.step)
        const timing = this.stepTimings.get(key)
        this.stepTimings.delete(key)
        const firstTokenTime = readFirstTokenTime(event.data.stream)
        if (timing?.stepStartTime != null && firstTokenTime != null) {
          this.options.stats.recordThinking(session.id, firstTokenTime - timing.stepStartTime)
        }
        /* 项目与分支采样基准:会话工作目录(缺省回退宿主进程 cwd) */
        const project = this.options.project.detect(session.header.cwd)
        /* 提示词字符增量:无新增时不发送该字段, 云端 ai_prompt_events_total 也据此计数 */
        let promptChars = 0
        const pendingPromptChars = this.pendingPromptChars.get(session.id) ?? 0
        if (pendingPromptChars > 0) {
          this.pendingPromptChars.delete(session.id)
          promptChars = pendingPromptChars
        }
        /* 不再每条消息一条独立心跳: 聚合窗口内多条消息的 Token 与提示词增量合并为一条 */
        this.accumulateAiHeartbeat(session, event.time, project, usage, promptChars)
        break
      }
      case 'tool/call': {
        this.recordToolCall(session, event.time, event.data.name)
        break
      }
      default: {
        /* PTC 子调用: PTC 程序内的工具调用落 tool/ptc-dispatch(0.2.2 线已存在该事件,
           0.3.0 起默认预设启用 PTC), 与 tool/call 同样按工具心跳计价,
           否则 PTC 会话里的工具活动整体漏记 */
        const ptc = readPtcDispatch(event, this.options.logger)
        if (ptc !== undefined) this.recordToolCall(session, event.time, ptc.name)
        break
      }
    }
  }
}

export type { CollectorOptions } from './types'
