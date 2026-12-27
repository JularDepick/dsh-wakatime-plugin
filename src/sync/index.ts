/*
 * 云端同步模块
 * 作者: JularDepick
 *
 * 已配置读取槽(OAuth 令牌)时,拉取 WakaTime summaries 的 AI 聚合字段
 * (最近 CLOUD_SUMMARY_RANGE),供前端战绩区同步展示云端最新数据;
 * 未配置凭证、网络异常或云端返回异常时静默返回 null,不阻塞插件。
 * 仅做读取式同步,不修改云端数据。
 * 结果在进程内缓存 SYNC_CACHE_TTL_MS:窗口内复用(切换标签页、刷新页面不重复请求云端),
 * 缓存与凭证绑定(换凭证或清除凭证后自动失效),force 选项用于手动刷新。
 */

import { CLOUD_SUMMARY_RANGE, SUMMARIES_PATH, SYNC_CACHE_TTL_MS, SYNC_MAX_RETRIES } from '../constants'
import type { AuthManager } from '../auth'
import { NotAuthenticatedError } from '../errors'
import { WakaTimeError } from '../http'
import type { ThrottleLogger } from '../log-throttle'
import { warnThrottled } from '../log-throttle'
import type { AuthHeader, HttpClient } from '../http'

/* 云端 AI 聚合结果(summaries grand_total 的 AI 字段,7 天窗口) */
export interface CloudSummary {
  /* 同步完成时刻(Unix 毫秒) */
  syncedAt: number
  /* 云端累计输入 Token */
  inputTokens: number
  /* 云端累计输出 Token */
  outputTokens: number
  /* 云端累计缓存命中输入 Token(ai_cached_input_tokens):官方计费输入的分量之一 */
  cachedInputTokens: number
  /* 云端累计提示词字符数(ai_prompt_length_sum) */
  promptChars: number
  /* 云端累计 AI 会话数(ai_sessions) */
  sessions: number
  /* 云端累计提示词事件数(ai_prompt_events_total) */
  promptEvents: number
}

/* grand_total 中可用的 AI 字段(其余忽略) */
interface GrandTotal {
  ai_input_tokens?: number | null
  ai_cached_input_tokens?: number | null
  ai_output_tokens?: number | null
  ai_prompt_length_sum?: number | null
  ai_sessions?: number | null
  ai_prompt_events_total?: number | null
}

interface SummariesResponse {
  data?: Array<{ grand_total?: GrandTotal | null } | null>
}

/* 云端同步选项 */
export interface SyncOptions {
  /* 忽略缓存强制刷新(手动同步按钮使用) */
  force?: boolean
}

/* 进程内缓存条目:与产生它的凭证绑定,避免换账号后串用旧数据 */
interface SyncCacheEntry {
  secret: string
  summary: CloudSummary
}

export type SyncFailure = 'unconfigured' | 'rejected' | 'failed'

export class CloudSync {
  private cache: SyncCacheEntry | undefined
  /* 最近一次失败的原因: 读取槽未配置 / 凭证被服务端拒绝 / 网络或上游失败 */
  private failure: SyncFailure | undefined
  /* 凭证代次: reset 时递增, 旧代次请求的迟到结果不能写回缓存或失败态 */
  private generation = 0

  constructor(
    private readonly http: HttpClient,
    private readonly auth: AuthManager,
    /* 最小日志面: 云端同步的任何失败都不影响交互, 但宿主日志里要留痕 */
    private readonly logger?: ThrottleLogger,
  ) {}

  /* 最近一次同步失败的原因(成功时为 undefined), 供小后端区分文案 */
  lastFailure(): SyncFailure | undefined {
    return this.failure
  }

  /* 丢弃进程内缓存(清除凭证后调用): 缓存条目持有产生它的凭证原文, 不应继续留在内存 */
  reset(): void {
    this.generation += 1
    this.cache = undefined
  }

  /* 拉取云端 AI 聚合;缓存窗口内直接复用;任何失败(未配置/网络/解析)均返回 null */
  async sync(options: SyncOptions = {}): Promise<CloudSummary | null> {
    const generation = this.generation
    let header: AuthHeader
    let secret: string
    try {
      header = await this.auth.getReadAuthHeader()
      secret = (await this.auth.getReadSecret()) ?? ''
    } catch (error) {
      /* 读不到认证头有两种原因: 未配置(未认证)与凭证被拒(与上层同口径按用户可区分的文案呈现) */
      if (generation === this.generation) this.failure = error instanceof NotAuthenticatedError ? 'unconfigured' : 'rejected'
      return null
    }
    if (generation !== this.generation) return null
    if (!secret) {
      this.failure = 'unconfigured'
      return null
    }
    const cached = this.cache
    if (
      cached !== undefined
      && cached.secret === secret
      && options.force !== true
      && Date.now() - cached.summary.syncedAt < SYNC_CACHE_TTL_MS
    ) {
      return cached.summary
    }
    try {
      const data = await this.http.request<SummariesResponse>(
        `${SUMMARIES_PATH}?range=${CLOUD_SUMMARY_RANGE}`,
        /* 同步是交互路径(界面按钮与凭证变更后的自动重同步): 重试次数压到 1 次,
           避免服务端持续 5xx 时把请求挂到数分钟 */
        { method: 'GET', auth: header, maxRetries: SYNC_MAX_RETRIES },
      )
      /* 凭证在请求期间再次变更: 旧代次的结果不能写入缓存或覆盖新账号快照 */
      if (generation !== this.generation) return null
      /* 只有"对象 + data 是数组"才算有效响应: 网关登录页或代理错误页可能返回 200 HTML,
         当成空数组会构造出全零成功快照并把已有云端聚合覆盖掉 */
      if (typeof data !== 'object' || data === null || !Array.isArray((data as SummariesResponse).data)) {
        this.failure = 'failed'
        warnThrottled(this.logger, 'sync-shape', '[wakatime] cloud summaries response has an unexpected shape; kept the previous snapshot')
        return null
      }
      const totals = (data as SummariesResponse).data ?? []
      /* 逐字段归一: 只有有限非负数才计入, 字符串/NaN/负值按 0 处理, 不让非数值污染整份快照 */
      const sum = (pick: (grand: GrandTotal) => unknown): number =>
        totals.reduce((acc, item) => {
          const value = pick(item?.grand_total ?? {})
          return acc + (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
        }, 0)
      const summary: CloudSummary = {
        syncedAt: Date.now(),
        inputTokens: sum((g) => g.ai_input_tokens),
        cachedInputTokens: sum((g) => g.ai_cached_input_tokens),
        outputTokens: sum((g) => g.ai_output_tokens),
        promptChars: sum((g) => g.ai_prompt_length_sum),
        sessions: sum((g) => g.ai_sessions),
        promptEvents: sum((g) => g.ai_prompt_events_total),
      }
      this.cache = { secret, summary }
      this.failure = undefined
      return summary
    } catch (error) {
      /* 网络/云端异常:保留既有缓存供窗口内继续展示,本次返回失败;原因写进宿主日志 */
      if (generation !== this.generation) return null
      warnThrottled(this.logger, 'sync-failed', '[wakatime] cloud summaries request failed: ' + String(error))
      this.failure = error instanceof WakaTimeError && (error.status === 401 || error.status === 403) ? 'rejected' : 'failed'
      return null
    }
  }
}
