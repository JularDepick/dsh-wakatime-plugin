/*
 * WakaTime 会话区域标签页组件
 * 作者: JularDepick
 *
 * Agent 协作战绩(全局):提示词字符总量(官方 ai_prompt_length 口径)、
 * 模型思考总时长、输出 TOKEN 总量、有效 TOKEN 消耗量(官方计费口径)、
 * 平均输出速度(输出 TOKEN ÷ 思考秒数,向下取整)等;
 * 双槽凭证管理(写入槽 API Key + 读取槽 OAuth 令牌, 小后端代理, 仅覆盖不可查看;
 * 两槽必须同属一个 WakaTime 用户, 更换凭证后本地战绩保留);
 * 上报记录日志(可展开/收起,调试级);主视图工具条左侧带只读账号状态,
 * 凭证变更与上报参数同属配置,由右上角按钮切换出的配置视图承载(ESC 切回主视图)。
 * 数据经 host webserver 接口读写(仅 web profile 提供)。
 * 语言跟随 dsh web UI 语言切换(字典经 locale 座位注入)。
 * 版式:内容直接铺在 tab 下,不再自建卡片(分区之间用分隔线区分),
 * 战绩为独立表格;字设与配色继承 profile 的 --dsw-font-* 与 --dsw-alias-* 令牌。
 * 官方控件形态自行复制(官方守则禁止外部插件 value-import Harness Client 包)。
 */

import { Fragment, useEffect, useRef, useState } from 'react'
import { detectSlotCredential } from '../credential-format'
import type { CredentialRejectReason, CredentialSlot } from '../credential-format'
import type { CSSProperties, MutableRefObject } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  API_KEY_PAGE_URL,
  DIGIT_GROUP_SIZES,
  OAUTH_TOKEN_PAGE_URL,
  WEB_CONFIG_PATH,
  WEB_CREDENTIAL_CLEAR_PATH,
  WEB_CREDENTIAL_PATH,
  WEB_LOGS_PATH,
  WEB_MIGRATE_PATH,
  WEB_RETRY_PATH,
  WEB_STATUS_PATH,
  WEB_SYNC_PATH,
  SYNC_CLIENT_HEADER,
  SYNC_FORCE_HEADER,
  REPORT_INTERVAL_MAX_SECONDS,
} from '../constants'
import type { DigitGrouping } from '../config'
import { averageOutputSpeed, effectiveTokens, formatThinkingDuration, groupDigits } from '../metrics'
import type { WebCredentialClearResponse, WebCredentialResponse, WebLogEntry, WebMigrateResponse, WebStatusResponse, WebSyncResponse } from '../webui/types'
import { httpStatus, isRequestAborted, isRequestTimeout, requestWithTimeout, SYNC_TIMEOUT_MS } from './request'
import css from './WakatimeTab.module.css'

/** 注册点推导的组件 props(conversation.view 会话座位不消费 + locale 座位) */
export type WakatimeTabProps =
  PropsRuntime<'conversation.view'>
  & PropsLocale<'wakatime'>

/** 配置草稿:status.config 的可编辑子集(语言跟随 dsh web,不在配置区) */
interface ConfigDraft {
  enabled: boolean
  reportInterval: number
  reportEnabled: boolean
  includeTokens: boolean
  includePrompts: boolean
  debug: boolean
  tableBorders: boolean
  /* 数位分隔符:千位(3 位一组)/ 万位(4 位一组),纯展示项 */
  digitGrouping: DigitGrouping
}

/** 提示文案的稳定标识: 状态只存码, 渲染时按当前 locale 取文案 */
type NoticeCode =
  | 'credentialCleared'
  | 'credentialClearedWithFallback'
  | 'credentialClearSkipped'
  | 'credentialClearError'
  | 'credentialSaved'
  | 'logsRetryUnavailable'
  | 'logsRetryBusy'
  | 'logsRetryFailed'
  | 'logsLegacyDone'
  | 'logsLegacyFailed'
  | 'stateLoadFailed'

/** 保存结果提示(info 为中性提示:操作已受理但本轮未完成) */
interface Notice {
  id: number
  kind: 'ok' | 'error' | 'info'
  code: NoticeCode
  /* 请求层失败: HTTP 状态码或超时, 渲染时按当前 locale 拼接 */
  status?: string
  timedOut?: boolean
  /* 凭证保存结果 */
  outcome?: 'replaced' | 'added' | 'unchanged'
  partial?: boolean
  /* 清除凭证时被环境变量占用而跳过的槽位 */
  skipped?: readonly CredentialSlot[]
  /* 服务端稳定错误码(清除失败等) */
  errorCode?: string
}

/** 请求失败的技术细节(只在渲染时拼进本地化文案) */
interface RequestFailureInfo {
  status?: string
  timedOut?: boolean
}

/** 配置字段的字段级错误 */
interface ConfigFieldError {
  code: 'readonly' | 'invalid' | 'timeout' | 'failed'
  status?: string
}

/** 凭证字段的字段级错误(服务端稳定错误码或请求层失败) */
interface CredentialFieldError {
  code: string
  status?: string
}

type SyncErrorCode = 'noCredential' | 'rejected' | 'failed' | 'credentialChanged' | 'timeout'

/* 路由与宿主共用同一份常量,避免两侧各自维护字符串导致漂移 */
const STATUS_PATH = WEB_STATUS_PATH
const CONFIG_PATH = WEB_CONFIG_PATH
const CREDENTIAL_PATH = WEB_CREDENTIAL_PATH
const CREDENTIAL_CLEAR_PATH = WEB_CREDENTIAL_CLEAR_PATH
const LOGS_PATH = WEB_LOGS_PATH
const SYNC_PATH = WEB_SYNC_PATH
const RETRY_PATH = WEB_RETRY_PATH
const MIGRATE_PATH = WEB_MIGRATE_PATH

/** 清除确认与提示停留时长:与官方 Toast 默认一致, 淡出结束后才卸载提示 */
const CONFIRM_MS = 3000
const NOTICE_MS = 3000
const NOTICE_FADE_MS = 1000
const NOTICE_TOTAL_MS = NOTICE_MS + NOTICE_FADE_MS + 100

/** 云端同步本地缓存时长(与服务端 SYNC_CACHE_TTL_MS 对齐):
 *  切换标签页会重新挂载组件,缓存命中时直接用上次结果,不再请求云端 */
const CLOUD_CACHE_MS = 5 * 60 * 1000

/* 模块级同步时间戳:同一页面会话内切换标签页不重复向小后端发起同步请求;
   云端数据本身已由服务端写入本地数据的云端快照,并另有服务端缓存 SYNC_CACHE_TTL_MS */
let lastSyncAt = 0

function syncedRecently(): boolean {
  return Date.now() - lastSyncAt < CLOUD_CACHE_MS
}

function markSynced(): void {
  lastSyncAt = Date.now()
}

function clearSynced(): void {
  lastSyncAt = 0
}

/** 紧凑次级按钮类名(官方 Button sm + outline) */
const compactButton = `${css.button} ${css.buttonSm} ${css.buttonOutline}`

/** 配置子页容器 id(供右上角按钮 aria-controls 指向) */
const CONFIG_PANEL_ID = 'wakatime-config-panel'
/* 字段级错误的稳定 id: aria-describedby 仅指向真实存在的错误说明 */
const REPORT_INTERVAL_FIELD_ID = 'wakatime-report-interval'

function configErrorId(key: keyof ConfigDraft): string {
  return `wakatime-config-${key}-error`
}

/**
 * 渲染 wakatime 标签页。
 * @param props - 框架座位:t 为 locale 座位,会话座位不消费。
 * @returns 战绩表、双槽凭证管理区、上报日志区与配置视图。
 */
export function WakatimeTab({ t }: WakatimeTabProps) {
  const [data, setData] = useState<WebStatusResponse | null>(null)
  const [draft, setDraft] = useState<ConfigDraft | null>(null)
  /* 两槽各自的输入框内容(写入槽 API Key, 读取槽 OAuth 令牌) */
  const [slotInputs, setSlotInputs] = useState<Record<CredentialSlot, string>>({ write: '', read: '' })
  const [logs, setLogs] = useState<readonly WebLogEntry[]>([])
  const [logsOpen, setLogsOpen] = useState(false)
  /* 上报记录请求状态: 只有成功拿到空数组才显示空态, 加载中与失败分开提示 */
  const [logsState, setLogsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [logsFailure, setLogsFailure] = useState<RequestFailureInfo | undefined>(undefined)
  const [loadError, setLoadError] = useState<string>()
  const [notice, setNotice] = useState<Notice>()
  /* 正在保存的槽位: 保存期间两槽按钮都禁用(取证要读写两侧, 并发保存会让结论落空) */
  const [savingSlot, setSavingSlot] = useState<CredentialSlot | undefined>(undefined)
  const [tick, setTick] = useState(0)
  /* 刷新请求序号: 只采用最后一次请求的结果, 避免旧响应覆盖新状态 */
  const reloadSeq = useRef(0)
  /* 正在提交的配置键: 提交未落定前不用服务端值覆盖草稿, 否则正在编辑的数字会被重置.
     用集合记录: 多个键同时提交时互不清除对方的保护 */
  const pendingPatch = useRef<Set<keyof ConfigDraft>>(new Set())
  /* 云端同步状态(战绩数值与云端快照由服务端解析后下发) */
  const [cloudState, setCloudState] = useState<'idle' | 'syncing' | 'error'>('idle')
  /* 同步失败原因(区分未配置凭证与网络失败),失败时展示在战绩标题行 */
  const [syncError, setSyncError] = useState<SyncErrorCode | undefined>(undefined)
  /* 正在重试的失败任务标识:在途期间禁用其它重试按钮,避免重复提交 */
  const [retryingId, setRetryingId] = useState<string | undefined>(undefined)
  /* 旧版数据迁移在途:期间禁用迁移入口 */
  const [migrating, setMigrating] = useState(false)
  /* 清除凭证二次确认(3 秒内点击确认,超时回归) */
  const [clearConfirm, setClearConfirm] = useState(false)
  /* 配置视图开关(右上角按钮切换 tab 内容,ESC 切回主视图) */
  const [configOpen, setConfigOpen] = useState(false)
  const configToggleRef = useRef<HTMLButtonElement | null>(null)
  /* 字段级错误只存稳定码, locale 切换后由渲染时的 t 重新取文案 */
  const [configErrors, setConfigErrors] = useState<Partial<Record<keyof ConfigDraft, ConfigFieldError>>>({})
  const [credentialErrors, setCredentialErrors] = useState<Partial<Record<CredentialSlot, CredentialFieldError>>>({})
  /* 所有在途请求的控制器: 组件卸载时统一 abort; 刷新与同步另有代次保护 */
  const aliveRef = useRef(true)
  const requestControllers = useRef<Set<AbortController>>(new Set())
  const reloadAbortRef = useRef<AbortController[]>([])
  const syncAbortRef = useRef<AbortController | null>(null)
  const syncSeq = useRef(0)
  const noticeIdRef = useRef(0)

  const beginRequest = (): AbortController => {
    const controller = new AbortController()
    requestControllers.current.add(controller)
    return controller
  }

  const finishRequest = (controller: AbortController): void => {
    requestControllers.current.delete(controller)
  }

  /* 凭证变更或卸载时让在途同步过期并取消, 旧响应不得再写战绩 */
  const invalidateSync = (): void => {
    syncSeq.current += 1
    syncAbortRef.current?.abort()
    syncAbortRef.current = null
  }

  const showNotice = (next: Omit<Notice, 'id'>): void => {
    noticeIdRef.current += 1
    setNotice({ ...next, id: noticeIdRef.current })
  }

  /* 卸载: 标记失活、作废刷新/同步代次并取消全部在途请求 */
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      reloadSeq.current += 1
      syncSeq.current += 1
      for (const controller of requestControllers.current) controller.abort()
      requestControllers.current.clear()
      reloadAbortRef.current = []
      syncAbortRef.current = null
    }
  }, [])

  /* 清除确认超时回归 */
  useEffect(() => {
    if (!clearConfirm) return
    const timer = setTimeout(() => { setClearConfirm(false) }, CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [clearConfirm])

  /* 切换配置视图后焦点保持在切换按钮上(打开与收起都不丢上下文; 首次挂载不抢焦点) */
  const configFocusReady = useRef(false)
  useEffect(() => {
    if (!configFocusReady.current) {
      configFocusReady.current = true
      return
    }
    configToggleRef.current?.focus()
  }, [configOpen])

  /* ESC 切回主视图: 冒泡阶段监听, 让数字字段先取消自己的草稿并阻止冒泡 */
  useEffect(() => {
    if (!configOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.stopPropagation()
      setConfigOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [configOpen])

  /* 清除已保存凭证(回退未配置;本地战绩保留)并刷新状态 */
  const clearCredentials = (): void => {
    if (!clearConfirm) {
      setClearConfirm(true)
      return
    }
    setClearConfirm(false)
    const controller = beginRequest()
    requestWithTimeout(async (signal) => {
      const response = await fetch(CREDENTIAL_CLEAR_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal,
      })
      const body = await response.json().catch(() => ({})) as WebCredentialClearResponse
      if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
      return body
    }, { signal: controller.signal })
      .then((body) => {
        if (!aliveRef.current) return
        invalidateSync()
        clearSynced()
        setCloudState('idle')
        setSyncError(undefined)
        /* 被环境变量占住的槽位清不掉, 其余已清: 明确点名, 否则用户以为全清了 */
        const skipped = body.skipped ?? []
        const fallbackWrite = data?.write.fromWakatimeCfg === true
        showNotice(skipped.length === 0
          ? { kind: 'ok', code: fallbackWrite ? 'credentialClearedWithFallback' : 'credentialCleared' }
          : { kind: 'info', code: 'credentialClearSkipped', skipped })
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || isRequestAborted(error)) return
        const code = error instanceof Error ? error.message : ''
        /* 只读态, 落盘失败与凭证被拒是不同原因, 不能都说成"清除失败, 请稍后重试" */
        if (code === 'config_readonly' || code === 'persist_failed' || code === 'env_locked') {
          showNotice({ kind: 'error', code: 'credentialClearError', errorCode: code })
          return
        }
        showNotice({
          kind: 'error',
          code: 'credentialClearError',
          ...(isRequestTimeout(error) ? { timedOut: true } : { status: httpStatus(error) }),
        })
      })
      .finally(() => { finishRequest(controller) })
  }

  /* 云端同步:向小后端拉取 summaries AI 聚合(force 为手动刷新,跳过两侧缓存);
     服务端把结果写入本地数据的云端快照并返回解析好的战绩视图,前端直接替换展示数据 */
  const syncCloud = (force = false): void => {
    /* 重入守卫: 在途同步未结算时忽略新的触发(定时刷新与手动按钮都可能命中) */
    if (!force && syncAbortRef.current !== null) return
    /* 每次同步一个递增代次: 旧响应晚到或已被取消时不得再写战绩 */
    const generation = ++syncSeq.current
    syncAbortRef.current?.abort()
    const controller = beginRequest()
    syncAbortRef.current = controller
    setCloudState('syncing')
    /* 强制刷新走自定义请求头而非查询参数: 查询参数会触发跨源请求,
       而浏览器对跨源子资源请求不带 Origin, 小后端会一律拒绝 */
    requestWithTimeout(async (signal) => {
      const response = await fetch(SYNC_PATH, {
        cache: 'no-store',
        /* 标识头是服务端要求: 跨站子资源请求带不了自定义头, 这条同步才能只被本界面触发 */
        headers: { [SYNC_CLIENT_HEADER]: '1', ...(force ? { [SYNC_FORCE_HEADER]: '1' } : {}) },
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json() as Promise<WebSyncResponse>
    }, { signal: controller.signal, timeoutMs: SYNC_TIMEOUT_MS })
      .then((result) => {
        if (generation !== syncSeq.current || !aliveRef.current) return
        if (result.ok && result.data) {
          markSynced()
          setData((previous) => (previous ? { ...previous, stats: result.data as WebStatusResponse['stats'] } : previous))
          setCloudState('idle')
          setSyncError(undefined)
        } else {
          setCloudState('error')
          if (result.error === 'credential changed') {
            /* 凭证已在别处变更: 拉一次状态并按新凭证重新同步 */
            setSyncError('credentialChanged')
            /* 先释放在途引用, 让紧接着的刷新可以立即触发新一轮同步 */
            syncAbortRef.current = null
            setTick((value) => value + 1)
            return
          }
          setSyncError(result.error === 'credential not configured'
            ? 'noCredential'
            : result.error === 'credential rejected' ? 'rejected' : 'failed')
        }
      })
      .catch((error: unknown) => {
        if (generation !== syncSeq.current || !aliveRef.current || isRequestAborted(error)) return
        setCloudState('error')
        setSyncError(isRequestTimeout(error) ? 'timeout' : 'failed')
      })
      .finally(() => {
        if (syncAbortRef.current === controller) syncAbortRef.current = null
        finishRequest(controller)
      })
  }

  /* 上报记录:失败行手动重试(移回推送队列并立即尝试一轮) */
  const retryLog = (id: string): void => {
    if (retryingId !== undefined) return
    setRetryingId(id)
    const controller = beginRequest()
    requestWithTimeout(async (signal) => {
      const response = await fetch(RETRY_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
        signal,
      })
      if (response.status === 404) return 404
      if (response.status === 503) return 503
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return 200
    }, { signal: controller.signal })
      .then((status) => {
        if (!aliveRef.current) return
        if (status === 404) {
          /* 任务已不在列表属中性状态而非失败: 用 info, 并刷新掉过期的失败行与按钮 */
          showNotice({ kind: 'info', code: 'logsRetryUnavailable' })
          setTick((value) => value + 1)
          return
        }
        if (status === 503) {
          /* 已放回队列但本轮没投递成功: 提示待自动重试, 不当作失败也不当作已重试 */
          showNotice({ kind: 'info', code: 'logsRetryBusy' })
          setTick((value) => value + 1)
          return
        }
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || isRequestAborted(error)) return
        /* 请求层失败: HTTP 状态或超时在渲染时按当前 locale 拼接 */
        showNotice({
          kind: 'error',
          code: 'logsRetryFailed',
          ...(isRequestTimeout(error) ? { timedOut: true } : { status: httpStatus(error) }),
        })
      })
      .finally(() => {
        if (aliveRef.current) setRetryingId(undefined)
        finishRequest(controller)
      })
  }

  /* 迁移检测到的旧版数据(界面上点击红字提示触发): 成功后刷新战绩与上报记录, 红字随之消失 */
  const migrateLegacy = (): void => {
    if (migrating) return
    setMigrating(true)
    const controller = beginRequest()
    requestWithTimeout(async (signal) => {
      const response = await fetch(MIGRATE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal,
      })
      const body = await response.json().catch(() => ({})) as WebMigrateResponse
      if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
      return body
    }, { signal: controller.signal })
      .then(() => {
        if (!aliveRef.current) return
        /* 迁移后战绩与旧队列都已并入, 云端缓存不再代表本地累计量 */
        invalidateSync()
        clearSynced()
        setCloudState('idle')
        setSyncError(undefined)
        showNotice({ kind: 'ok', code: 'logsLegacyDone' })
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || isRequestAborted(error)) return
        showNotice({
          kind: 'error',
          code: 'logsLegacyFailed',
          ...(isRequestTimeout(error) ? { timedOut: true } : { status: httpStatus(error) }),
        })
      })
      .finally(() => {
        if (aliveRef.current) setMigrating(false)
        finishRequest(controller)
      })
  }

  /* 拉取状态与上报日志;已配置且本地无云端缓存时才同步 */
  const reload = (): void => {
    const seq = reloadSeq.current + 1
    reloadSeq.current = seq
    for (const controller of reloadAbortRef.current) controller.abort()
    const statusController = beginRequest()
    const logsController = beginRequest()
    reloadAbortRef.current = [statusController, logsController]
    setLoadError(undefined)
    setLogsState('loading')
    setLogsFailure(undefined)
    requestWithTimeout(async (signal) => {
      const response = await fetch(STATUS_PATH, { cache: 'no-store', headers: { [SYNC_CLIENT_HEADER]: '1' }, signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json() as Promise<WebStatusResponse>
    }, { signal: statusController.signal })
      .then((next) => {
        if (seq !== reloadSeq.current || !aliveRef.current) return
        /* 形状校验: 中间层(缓存/代理)回 200 但结构不对时按加载失败处理, 避免渲染层抛错白屏 */
        if (typeof next !== 'object' || next === null
          || typeof next.config !== 'object' || next.config === null
          || typeof next.stats !== 'object' || next.stats === null) {
          throw new Error('unexpected status payload')
        }
        setData(next)
        /* 有未落定的配置提交时保留草稿, 服务端值在提交成功后随下一次刷新落地 */
        if (pendingPatch.current.size === 0) setDraft(fromConfig(next.config))
        /* 云端同步只依赖读取槽: 只配好读取槽时也能同步, 不必等两槽齐备 */
        if (next.read.configured && !syncedRecently()) syncCloud()
      })
      .catch((error: unknown) => {
        if (seq !== reloadSeq.current || !aliveRef.current || isRequestAborted(error)) return
        setLoadError(error instanceof Error ? error.message : '')
        /* 已有数据时刷新失败也要让用户看见, 否则会以为界面是最新的 */
        if (data !== null) {
          showNotice({
            kind: 'error',
            code: 'stateLoadFailed',
            ...(isRequestTimeout(error) ? { timedOut: true } : { status: httpStatus(error) }),
          })
        }
      })
      .finally(() => { finishRequest(statusController) })
    requestWithTimeout(async (signal) => {
      const response = await fetch(LOGS_PATH, { cache: 'no-store', headers: { [SYNC_CLIENT_HEADER]: '1' }, signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      /* 后端异常时回的是 { ok:false } 对象: 非数组按加载失败处理, 不误报成空记录 */
      if (!Array.isArray(body)) throw new Error('unexpected logs payload')
      return body as readonly WebLogEntry[]
    }, { signal: logsController.signal })
      .then((next) => {
        /* 与状态请求同一序号: 过期响应的记录不覆盖新状态 */
        if (seq !== reloadSeq.current || !aliveRef.current) return
        setLogs(next)
        setLogsState('ready')
        setLogsFailure(undefined)
      })
      .catch((error: unknown) => {
        if (seq !== reloadSeq.current || !aliveRef.current || isRequestAborted(error)) return
        /* 保留上一次拿到的记录, 同时明确显示加载失败与刷新入口 */
        setLogsState('error')
        setLogsFailure(isRequestTimeout(error) ? { timedOut: true } : { status: httpStatus(error) })
      })
      .finally(() => { finishRequest(logsController) })
  }

  useEffect(() => { reload() }, [tick])

  /* 上报记录失败原因: 已知类别映射为字典文案, 未覆盖的原文不再直出(中文界面里出现英文整句),
     统一落到"其它错误", 需要原文时看宿主日志 */
  const describeErrorText = (error: string | undefined, errorKind?: WebLogEntry['errorKind']): string => {
    if (error === undefined || error === '') return ''
    /* 优先使用引擎写入的稳定错误类别: 响应摘要中的任意文本(如 token, 5xx)不参与分类 */
    switch (errorKind) {
      case 'credential': return t('logs.errCredential')
      case 'rateLimit': return t('logs.errRateLimit')
      case 'payload': return t('logs.errPayload')
      case 'responseShape': return t('logs.errResponseShape')
      case 'response': return t('logs.errResponse')
      case 'network': return t('logs.errNetwork')
      case 'unknown': return t('logs.errUnknown')
      default: break
    }
    /* 旧记录没有 errorKind: 回退到原文匹配, 先识别批量响应异常与非 JSON 响应,
       避免响应摘要或旧错误文案被误归为凭证/载荷问题 */
    if (/bulk heartbeat response (shape not recognized|entry count mismatch)|bulk response entry (without a status code|shape not recognized)/i.test(error)) return t('logs.errResponseShape')
    if (/non-JSON|Network response lost/i.test(error)) return t('logs.errResponse')
    if (/scope|permission|unauthor|credential|api key|token|401/i.test(error)) return t('logs.errCredential')
    if (/status 429|rate limit/i.test(error)) return t('logs.errRateLimit')
    if (/status (400|404|413|422)/i.test(error)) return t('logs.errPayload')
    if (/network|timeout|ENOTFOUND|ECONN|fetch failed|5\d\d|^HTTP \d{3}$/i.test(error)) return t('logs.errNetwork')
    return t('logs.errUnknown')
  }

  /* 传输层失败只保留语言中立的 HTTP 状态码: "Failed to fetch" 与 "unexpected status payload"
     这类英文技术原文不再拼进中文句子, 需要原文时看宿主日志 */
  const transportSuffix = (message: string): string => {
    const matched = /^HTTP (\d{3})$/.exec(message.trim())
    return matched === null ? '' : ` (HTTP ${matched[1]})`
  }

  /* 提示在淡出结束后自动卸载; 新提示换 id 重播动画, 旧计时器不误清新提示 */
  useEffect(() => {
    if (!notice) return
    const id = notice.id
    const timer = setTimeout(() => {
      setNotice((previous) => (previous?.id === id ? undefined : previous))
    }, NOTICE_TOTAL_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const patch = (key: keyof ConfigDraft, value: ConfigDraft[keyof ConfigDraft]): void => {
    /* 与"服务端已生效的值"比较: 数字字段先在草稿改值再提交, 拿草稿比较会把提交全部短路掉 */
    /* 该键有未落定的提交时不走短路: 否则开关快速连点会被旧的服务端值挡回, 表现为点了没反应 */
    if (!pendingPatch.current.has(key) && data !== null && (data.config as ConfigDraft)[key] === value) return
    pendingPatch.current.add(key)
    setDraft((previous) => (previous ? { ...previous, [key]: value } : previous))
    setNotice(undefined)
    setConfigErrors((previous) => {
      if (previous[key] === undefined) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
    /* 单键写入,小后端即时应用并持久化:配置改动无需保存按钮 */
    const controller = beginRequest()
    requestWithTimeout(async (signal) => {
      const response = await fetch(CONFIG_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
        signal,
      })
        if (!response.ok) {
          /* 稳定错误码优先: 只读态与取值非法都能给出可操作的中文说明,
             不把裸状态码或英文原文抛给界面; 读不出错误码时退回状态码 */
          const body = await response.json().catch(() => null) as { error?: unknown } | null
          const code = typeof body?.error === 'string' ? body.error : ''
          if (code === 'config_readonly') throw new Error('config_readonly')
          /* 取值非法时带上服务端指出的字段名, 界面据此点出是哪一项不合规 */
          if (code === 'invalid-value') {
            const field = typeof (body as { field?: unknown } | null)?.field === 'string' ? (body as { field: string }).field : ''
            throw new Error('invalid_value|' + field)
          }
          throw new Error(`HTTP ${response.status}`)
        }
      return response
    }, { signal: controller.signal })
      .then(() => {
        if (!aliveRef.current) return
        /* 服务端已按新配置重算战绩与展示项, 刷新状态使主视图同步 */
        pendingPatch.current.delete(key)
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        if (isRequestAborted(error)) {
          pendingPatch.current.delete(key)
          return
        }
        if (!aliveRef.current) return
        const message = (error as Error).message
        const fieldError: ConfigFieldError = message === 'config_readonly'
          ? { code: 'readonly' }
          : message.startsWith('invalid_value')
            ? { code: 'invalid' }
            : isRequestTimeout(error)
              ? { code: 'timeout' }
              : { code: 'failed', status: httpStatus(error) }
        /* 服务端错误留在对应字段旁, 不再只靠短暂全局飘窗 */
        setConfigErrors((previous) => ({ ...previous, [key]: fieldError }))
        /* 写入失败:重新拉取状态,使草稿回到服务端已生效的值 */
        pendingPatch.current.delete(key)
        setTick((value) => value + 1)
      })
      .finally(() => { finishRequest(controller) })
  }

  /* 数字字段取消编辑时把父草稿回滚到服务端已生效的值 */
  const draftOnly = (key: keyof ConfigDraft, value: ConfigDraft[keyof ConfigDraft]): void => {
    setDraft((previous) => (previous ? { ...previous, [key]: value } : previous))
  }

  /* 凭证保存或更换:前端先按槽位校验格式, 小后端再权威校验、
     验证有效性并取证两槽是否同一账号;成功后清空该槽输入框并刷新状态(本地战绩不受影响) */
  const saveCredential = (slot: CredentialSlot): void => {
    /* 重入守卫: 在途保存未结算前忽略重复提交(双击与自动化场景都会命中) */
    if (savingSlot !== undefined) return
    const value = slotInputs[slot].trim()
    /* 格式不通过时前端直接拦下(不发请求), 但要给出提示:
       按钮虽被 disabled, 回车或自动化提交仍可能走到这里, 静默无反应最容易被当成故障 */
    const detection = detectSlotCredential(value, slot)
    if (!detection.ok) {
      /* 识别阶段的原因与服务端错误码只差一处命名(unknown / unknown_format), 复用同一套文案 */
      const code = detection.reason === 'unknown' ? 'unknown_format' : detection.reason
      setCredentialErrors((previous) => ({ ...previous, [slot]: { code } }))
      return
    }
    setSavingSlot(slot)
    setNotice(undefined)
    setCredentialErrors((previous) => {
      if (previous[slot] === undefined) return previous
      const next = { ...previous }
      delete next[slot]
      return next
    })
    const controller = beginRequest()
    requestWithTimeout(async (signal) => {
      const response = await fetch(CREDENTIAL_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slot, secret: value }),
        signal,
      })
      const result = await response.json().catch(() => null) as WebCredentialResponse | null
      return { response, result }
    }, { signal: controller.signal })
      .then(({ response, result }) => {
        if (!aliveRef.current) return
        if (!response.ok || result === null || result.ok !== true) {
          const serverCode = result !== null && typeof result.error === 'string' && result.error !== ''
            ? result.error
            : undefined
          setCredentialErrors((previous) => ({
            ...previous,
            [slot]: serverCode === undefined
              ? { code: 'saveFailed', status: response.ok ? undefined : String(response.status) }
              : { code: serverCode },
          }))
          return
        }
        setCredentialErrors((previous) => {
          if (previous[slot] === undefined) return previous
          const next = { ...previous }
          delete next[slot]
          return next
        })
        setSlotInputs((previous) => ({ ...previous, [slot]: '' }))
        /* existed 表示与已保存的是同一份凭证: 不能提示成已保存/新增 */
        const outcome = result.existed === true ? 'unchanged' : result.replaced === true ? 'replaced' : 'added'
        const partial = result.paired === false
        /* 另一槽还空着时上报仍暂停, 提示里说清楚, 别让用户以为已经修好 */
        showNotice({ kind: partial || outcome === 'unchanged' ? 'info' : 'ok', code: 'credentialSaved', outcome, partial })
        /* 换了账号:同步节流与错误态重置,下次按新令牌重新同步 */
        invalidateSync()
        clearSynced()
        setCloudState('idle')
        setSyncError(undefined)
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || isRequestAborted(error)) return
        setCredentialErrors((previous) => ({
          ...previous,
          [slot]: isRequestTimeout(error)
            ? { code: 'timeout' }
            : { code: 'saveFailed', status: httpStatus(error) },
        }))
      })
      .finally(() => {
        if (aliveRef.current) setSavingSlot(undefined)
        finishRequest(controller)
      })
  }

  return (
    <div className={css.tab}>
      <div className={css.column}>
        <div className={css.content}>
          {loadError !== undefined && data === null ? (
            <div role="status">
              <p className={css.error}>
                {t('state.loadFailed')}
                {loadError === 'timeout' ? ': ' + t('request.timeout') : transportSuffix(loadError ?? '')}
              </p>
              {/* 首屏失败时战绩区未渲染, 刷新入口必须在这里给, 否则只能切走标签页再回来 */}
              <button type="button" className={compactButton} onClick={() => setTick((value) => value + 1)}>
                {t('action.refresh')}
              </button>
            </div>
          ) : null}

          {data === null || draft === null ? (
            loadError === undefined ? <p className={css.muted}>{t('state.loading')}</p> : null
          ) : (
            <WakatimePanels
              t={t}
              data={data}
              draft={draft}
              logs={logs}
              logsOpen={logsOpen}
              logsState={logsState}
              logsFailure={logsFailure}
              cloudState={cloudState}
              syncError={syncError}
              retryingId={retryingId}
              migrating={migrating}
              slotInputs={slotInputs}
              savingSlot={savingSlot}
              clearConfirm={clearConfirm}
              configOpen={configOpen}
              configToggleRef={configToggleRef}
              configErrors={configErrors}
              credentialErrors={credentialErrors}
              describeErrorText={describeErrorText}
              onToggleLogs={() => { setLogsOpen(!logsOpen) }}
              onToggleConfig={() => { setConfigOpen(!configOpen) }}
              onRefresh={() => { setTick((value) => value + 1) }}
              onSync={() => { syncCloud(true) }}
              onRetry={retryLog}
              onMigrate={migrateLegacy}
              onClearCredentials={clearCredentials}
              onSlotInput={(slot, value) => {
                setSlotInputs((previous) => ({ ...previous, [slot]: value }))
                setCredentialErrors((previous) => {
                  if (previous[slot] === undefined) return previous
                  const next = { ...previous }
                  delete next[slot]
                  return next
                })
              }}
              onSaveSlot={saveCredential}
              onPatch={patch}
              onDraft={draftOnly}
            />
          )}
        </div>
      </div>

      {notice ? (
        <div
          key={notice.id}
          className={css.toast}
          role="status"
          data-kind={notice.kind}
          onAnimationEnd={(event) => {
            if (event.target !== event.currentTarget) return
            if (!event.animationName.includes('dsh-toast-fade')) return
            setNotice((previous) => (previous?.id === notice.id ? undefined : previous))
          }}
        >
          <span className={css.toastDot} aria-hidden="true" />
          <span className={css.toastText}>{noticeText(notice, t)}</span>
        </div>
      ) : null}
    </div>
  )
}

/** 面板属性(数据与回调均由主体下发,便于主体只负责数据编排) */
interface PanelsProps {
  t: (key: Parameters<WakatimeTabProps['t']>[0]) => string
  data: WebStatusResponse
  draft: ConfigDraft
  logs: readonly WebLogEntry[]
  logsOpen: boolean
  logsState: 'loading' | 'ready' | 'error'
  logsFailure?: RequestFailureInfo
  cloudState: 'idle' | 'syncing' | 'error'
  syncError?: SyncErrorCode
  retryingId?: string
  /* 旧版数据迁移进行中(迁移按钮在此期间禁用) */
  migrating: boolean
  /* 两槽输入框内容与在途保存的槽位 */
  slotInputs: Record<CredentialSlot, string>
  savingSlot?: CredentialSlot
  clearConfirm: boolean
  configOpen: boolean
  configToggleRef: MutableRefObject<HTMLButtonElement | null>
  configErrors: Partial<Record<keyof ConfigDraft, ConfigFieldError>>
  credentialErrors: Partial<Record<CredentialSlot, CredentialFieldError>>
  describeErrorText: (error: string | undefined, errorKind?: WebLogEntry['errorKind']) => string
  onToggleLogs: () => void
  onToggleConfig: () => void
  onRefresh: () => void
  onSync: () => void
  onRetry: (id: string) => void
  onMigrate: () => void
  onClearCredentials: () => void
  onSlotInput: (slot: CredentialSlot, value: string) => void
  onSaveSlot: (slot: CredentialSlot) => void
  onPatch: (key: keyof ConfigDraft, value: ConfigDraft[keyof ConfigDraft]) => void
  onDraft: (key: keyof ConfigDraft, value: ConfigDraft[keyof ConfigDraft]) => void
}

/** 请求层失败后缀: 超时用当前 locale 文案, HTTP 只保留状态码 */
function failureSuffix(info: { timedOut?: boolean; status?: string }, t: PanelsProps['t']): string {
  if (info.timedOut === true) return ': ' + t('request.timeout')
  return info.status === undefined ? '' : ` (HTTP ${info.status})`
}

/** 凭证错误码映射为当前 locale 文案(状态只保存稳定码) */
function credentialErrorText(code: string | undefined, t: PanelsProps['t']): string {
  if (code === 'empty') return t('credential.errEmpty')
  if (code === 'client_secret') return t('credential.errClientSecret')
  if (code === 'api_key_format') return t('credential.errApiKeyFormat')
  if (code === 'oauth_format') return t('credential.errOauthFormat')
  if (code === 'wrong_slot') return t('credential.errWrongSlot')
  if (code === 'unknown_format') return t('credential.errUnknownFormat')
  if (code === 'env_locked') return t('credential.errEnvLocked')
  if (code === 'write_scope') return t('credential.errWriteScope')
  if (code === 'read_scope') return t('credential.errReadScope')
  if (code === 'network') return t('credential.errNetwork')
  if (code === 'different_account') return t('credential.errDifferentAccount')
  if (code === 'config_readonly') return t('credential.errConfigReadonly')
  if (code === 'persist_failed') return t('credential.errPersistFailed')
  /* 未知错误码不再直显服务端英文原文或误报为凭证无效 */
  return t('credential.saveFailed')
}

/** 提示状态按当前 locale 渲染: locale 切换后旧提示也会跟着换语言 */
function noticeText(notice: Notice, t: PanelsProps['t']): string {
  switch (notice.code) {
    case 'credentialCleared': return t('credential.cleared')
    case 'credentialClearedWithFallback': return t('credential.clearedWithFallback')
    case 'credentialClearSkipped': {
      const slots = notice.skipped ?? []
      return t('credential.clearSkipped') + ': '
        + slots.map((slot) => (slot === 'write' ? t('status.slotWrite') : t('status.slotRead'))).join(' / ')
    }
    case 'credentialClearError': {
      const base = notice.errorCode === 'config_readonly'
        ? t('credential.errConfigReadonly')
        : notice.errorCode === 'persist_failed'
          ? t('credential.errPersistFailed')
          : notice.errorCode === 'env_locked'
            ? t('credential.errEnvLocked')
            : t('credential.clearFailed')
      return base + failureSuffix(notice, t)
    }
    case 'credentialSaved': {
      const base = notice.outcome === 'unchanged'
        ? t('credential.unchanged')
        : notice.outcome === 'replaced' ? t('credential.replaced') : t('credential.added')
      return notice.partial === true ? base + ' · ' + t('credential.partial') : base
    }
    case 'logsRetryUnavailable': return t('logs.retryUnavailable')
    case 'logsRetryBusy': return t('logs.retryBusy')
    case 'logsRetryFailed': return t('logs.retryFailed') + failureSuffix(notice, t)
    case 'logsLegacyDone': return t('logs.legacyDone')
    case 'logsLegacyFailed': return t('logs.legacyFailed') + failureSuffix(notice, t)
    case 'stateLoadFailed': return t('state.loadFailed') + failureSuffix(notice, t)
    default: return ''
  }
}

/** 同步失败码按当前 locale 渲染 */
function syncErrorText(code: SyncErrorCode, t: PanelsProps['t']): string {
  if (code === 'noCredential') return t('cloud.errNoCredential')
  if (code === 'rejected') return t('cloud.errRejected')
  if (code === 'credentialChanged') return t('cloud.errCredentialChanged')
  if (code === 'timeout') return t('cloud.errTimeout')
  return t('cloud.errFailed')
}

/**
 * 渲染主视图(只读账号状态 + 战绩 → 上报记录)或配置视图(凭证管理 → 上报参数)。
 * 战绩为独立表格;分区之间用分隔线区分,不自建卡片;
 * 右上角按钮在两个视图之间切换 tab 内容(ESC 切回主视图)。
 * @param props - 数据、草稿与回调集合。
 * @returns 当前视图内容。
 */
function WakatimePanels(props: PanelsProps) {
  const { t, data, draft, logs, logsOpen, logsState, logsFailure, cloudState, syncError } = props
  const { slotInputs, savingSlot, clearConfirm } = props
  const { configOpen, configToggleRef, configErrors, credentialErrors } = props
  const { describeErrorText, onToggleLogs, onRefresh, onSync, onRetry, onMigrate, onClearCredentials, onToggleConfig } = props
  const { onSlotInput, onSaveSlot, onPatch, onDraft } = props
  /* 战绩视图由服务端解析:本地累计量已与云端快照逐项取最大 */
  const view = data.stats  /* 表格边框:配置项驱动(默认开启),关闭时退回仅横向分隔线的观感 */
  const bordered = draft.tableBorders ? 'true' : 'false'
  /* 数值展示的每组位数:千位 3 位、万位 4 位(两者都用英文逗号分隔) */
  const groupSize = DIGIT_GROUP_SIZES[draft.digitGrouping]
  /* 配置项依赖关系: enabled 是上报总开关; reportEnabled 只在总开关开启时可改;
     reportInterval 只在两者都开启时生效; 上报字段只随 enabled; 展示与诊断独立 */
  const readOnly = data.readOnly === true
  const reportingEnabled = draft.enabled
  const reportingControlsDisabled = readOnly || !reportingEnabled
  const intervalDisabled = reportingControlsDisabled || !draft.reportEnabled
  const syncFailure = cloudState === 'error'
    ? (syncError === undefined ? t('cloud.failed') : syncErrorText(syncError, t))
    : ''
  const cloudMeta = view.cloud
    ? `${t('cloud.syncedAt')}: ${formatTime(view.cloud.syncedAt)}${syncFailure === '' ? '' : ` · ${syncFailure}`}`
    : (syncFailure === '' ? t('cloud.never') : syncFailure)

  /* 字段级错误在渲染时按当前 locale 取文案, 不把已翻译字符串存进 state */
  const configErrorText = (error: ConfigFieldError): string => {
    if (error.code === 'readonly') return t('config.errReadonly')
    if (error.code === 'invalid') return t('config.invalidValue')
    if (error.code === 'timeout') return t('config.saveFailed') + ': ' + t('request.timeout')
    return t('config.saveFailed') + failureSuffix({ status: error.status }, t)
  }
  const credentialFieldErrorText = (error: CredentialFieldError): string => {
    if (error.code === 'timeout') return t('credential.saveFailed') + ': ' + t('request.timeout')
    if (error.code === 'saveFailed') return t('credential.saveFailed') + failureSuffix({ status: error.status }, t)
    return credentialErrorText(error.code, t)
  }

  /* 上报记录结果文案:成功 / 失败 / 已重试(重试行不关心重试结果) */
  const logStateText = (entry: WebLogEntry): string => {
    if (entry.ok) return t('logs.success')
    return entry.state === 'retried' ? t('logs.retried') : t('logs.failed')
  }

  /* 上报记录详情:失败原因(稳定标识映射)与本次上报内容摘要(类别计数与项目/分支);
     旧版记录没有摘要时回退为心跳对象 */
  const logDetail = (entry: WebLogEntry): string => {
    const reason = describeErrorText(entry.error, entry.errorKind)
    const base = entry.detail ?? entry.entity ?? ''
    const attempts = entry.attempts === undefined
      ? ''
      : t('logs.attempts').replace('{n}', String(entry.attempts))
    const batch = entry.batchId === undefined ? '' : t('logs.batch').replace('{id}', entry.batchId.slice(0, 8))
    const retries = entry.retryCount === undefined || entry.retryCount === 0
      ? ''
      : t('logs.retries').replace('{n}', String(entry.retryCount))
    const content = [base, attempts, batch, retries].filter((part) => part !== '').join(' · ')
    if (reason === '') return content
    return content === '' ? reason : `${reason} · ${content}`
  }

  /* 视图切换按钮:主视图与配置视图共用(靠右,主视图左侧留给只读账号状态) */
  const toggleButton = (
    <button
      type="button"
      ref={configToggleRef}
      className={`${compactButton} ${css.toolbarEnd}`}
      aria-expanded={configOpen}
      /* 配置面板未渲染时不存在对应元素, 此时不指向它 */
      {...(configOpen ? { 'aria-controls': CONFIG_PANEL_ID } : {})}
      onClick={onToggleConfig}
    >
      {configOpen ? t('config.collapse') : t('config.open')}
    </button>
  )

  /* 只读账号状态:主视图复制一份展示(与配置视图的凭证区同源,不含任何写操作入口).
     凭证被服务端拒绝时这里改为告警态; 上报总开关关闭时显示关闭状态并隐藏上报相关告警, 重新开启后恢复 */
  const rejected = data.transmission?.rejected ?? null
  const activeRejected = reportingEnabled ? rejected : null
  const accountStatus = (
    <span className={css.statusLine}>
      <span className={css.tag} data-tone={!reportingEnabled ? 'outline' : activeRejected !== null ? 'danger' : data.configured ? 'success' : 'outline'}>
        {!reportingEnabled
          ? t('status.reportingOff')
          : activeRejected !== null
          ? t('status.rejectedShort')
          : data.configured ? t('status.configured') : t('status.notConfigured')}
      </span>
      {data.configured && data.username ? (
        <span className={`${css.muted} ${css.statusText}`}>
          {t('status.loggedInAs').replace('{name}', data.username)}
        </span>
      ) : null}
    </span>
  )

  /* 逐槽本地格式校验: 形态不符或填错槽位时前端直接拦下, 不发请求 */
  const localErrorText = (reason: CredentialRejectReason): string => {
    if (reason === 'client_secret') return t('credential.errClientSecret')
    if (reason === 'api_key_format') return t('credential.errApiKeyFormat')
    if (reason === 'oauth_format') return t('credential.errOauthFormat')
    if (reason === 'wrong_slot') return t('credential.errWrongSlot')
    return t('credential.errUnknownFormat')
  }
  const writeDetection = detectSlotCredential(slotInputs.write, 'write')
  const readDetection = detectSlotCredential(slotInputs.read, 'read')
  const writeInputError = slotInputs.write.trim() === '' || writeDetection.ok
    ? undefined
    : localErrorText(writeDetection.reason)
  const readInputError = slotInputs.read.trim() === '' || readDetection.ok
    ? undefined
    : localErrorText(readDetection.reason)
  const writeError = writeInputError ?? (credentialErrors.write === undefined ? undefined : credentialFieldErrorText(credentialErrors.write))
  const readError = readInputError ?? (credentialErrors.read === undefined ? undefined : credentialFieldErrorText(credentialErrors.read))

  /* 单槽控件: 状态标签与打码值一行, 输入框 + 保存按钮一行, 输入框下方只写一行官网地址 */
  const slotField = (
    slot: CredentialSlot,
    status: WebStatusResponse['write'],
    title: string,
    placeholder: string,
    hint: string,
    value: string,
    formatOk: boolean,
    errorText: string | undefined,
  ) => {
    const errorId = `wakatime-credential-${slot}-error`
    return (
      <div className={css.field}>
        <span className={css.fieldLabel}>{title}</span>
        <div className={css.credentialRow}>
          <span className={css.tag} data-tone={status.configured ? 'success' : 'outline'}>
            {status.configured ? t('status.slotConfigured') : t('status.slotMissing')}
          </span>
          {status.maskedSecret === undefined ? null : (
            <span className={css.muted}>{status.maskedSecret}</span>
          )}
          {status.fromEnv ? <span className={css.muted}>{t('credential.fromEnv')}</span> : null}
          {status.fromWakatimeCfg ? <span className={css.muted}>{t('credential.fromWakatimeCfg')}</span> : null}
          {status.updatedAt === undefined ? null : (
            <span className={css.muted}>
              {t('credential.updatedAt')}
              {': '}
              {formatTime(status.updatedAt)}
            </span>
          )}
        </div>
        <div className={css.credentialRow}>
          <input
            className={css.input}
            type="password"
            autoComplete="off"
            aria-label={title}
            placeholder={placeholder}
            value={value}
            disabled={data.readOnly === true}
            aria-invalid={errorText !== undefined}
            aria-describedby={errorText === undefined ? undefined : errorId}
            onChange={(event) => { onSlotInput(slot, event.target.value) }}
          />
          <button
            type="button"
            className={`${css.button} ${css.buttonPrimary}`}
            disabled={savingSlot !== undefined || !formatOk || data.readOnly === true}
            onClick={() => { onSaveSlot(slot) }}
          >
            {savingSlot === slot ? t('config.saving') : t('credential.save')}
          </button>
        </div>
        {errorText === undefined ? null : <p className={css.error} id={errorId}>{errorText}</p>}
        <span className={css.muted}>{hint}</span>
      </div>
    )
  }

  /* 凭证管理属于配置: 两槽各自的状态与输入框(写入槽 API Key, 读取槽 OAuth 令牌) + 清除;
      只读态(配置结构版本更高)下禁用一切写入入口, 避免把新版本数据覆盖掉 */
  const credentialSection = (
    <section id={CONFIG_PANEL_ID} className={css.section}>
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('credential.title')}</h3>
        <div className={css.actions}>
          <span className={css.tag} data-tone={data.configured ? 'success' : 'outline'}>
            {data.configured ? t('status.configured') : t('status.notConfigured')}
          </span>
          {(data.write.configured && !data.write.fromWakatimeCfg) || data.read.configured ? (
            <button
              type="button"
              className={clearConfirm
                ? `${css.button} ${css.buttonSm} ${css.buttonDanger}`
                : compactButton}
              disabled={data.readOnly === true}
              onClick={onClearCredentials}
            >
              {clearConfirm ? t('credential.clearConfirm') : t('credential.clear')}
            </button>
          ) : null}
          <button type="button" className={compactButton} onClick={onRefresh}>
            {t('action.refresh')}
          </button>
        </div>
      </div>
      {slotField(
        'write',
        data.write,
        t('credential.slotWrite'),
        t('credential.placeholderApiKey'),
        API_KEY_PAGE_URL,
        slotInputs.write,
        writeDetection.ok,
        writeError,
      )}
      {slotField(
        'read',
        data.read,
        t('credential.slotRead'),
        t('credential.placeholderOauth'),
        OAUTH_TOKEN_PAGE_URL,
        slotInputs.read,
        readDetection.ok,
        readError,
      )}
    </section>
  )

  /* 两个视图共用同一工具条结构: 切换按钮始终在同一位置, 打开配置时 DOM 不重建、焦点不丢 */
  const toolbar = (
    <div className={css.toolbar}>
      {configOpen ? null : accountStatus}
      {toggleButton}
    </div>
  )

  /* 只读横幅放在视图分支之前: 配置页里全部写入控件变灰时必须能直接看到原因 */
  const readOnlyBanners = (
    <>
      {data.readOnly ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.readOnlyTitle')}</span>
          <span>{t('status.readOnlyDetail')}</span>
        </div>
      ) : null}

      {/* 数据侧只读同样要可见: 否则数字照常增长, 退出即丢, 用户完全无从察觉 */}
      {data.dataReadOnly ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.dataReadOnlyTitle')}</span>
          <span>{t('status.dataReadOnlyDetail')}</span>
        </div>
      ) : null}
    </>
  )

  /* 配置视图:直接切换 tab 内容(不另起浮层) */
  const configView = (
    <>
      {credentialSection}
      <section className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>{t('config.title')}</h3>
        </div>
        <div className={css.configGrid}>
          <div className={`${css.configGroup} ${css.configGroupWide}`}>
            <span className={css.groupTitle}>{t('config.groupReporting')}</span>
            <ToggleField
              label={t('config.enabled')}
              checked={draft.enabled}
              onChange={(value) => { onPatch('enabled', value) }}
              disabled={readOnly}
              error={configErrors.enabled === undefined ? undefined : configErrorText(configErrors.enabled)}
              errorId={configErrorId('enabled')}
            />
            <div className={css.configSubgrid}>
              <div className={css.configGroup}>
                <span className={css.groupTitle}>{t('config.groupSchedule')}</span>
                <ToggleField
                  label={t('config.reportEnabled')}
                  checked={draft.reportEnabled}
                  onChange={(value) => { onPatch('reportEnabled', value) }}
                  disabled={reportingControlsDisabled}
                  error={configErrors.reportEnabled === undefined ? undefined : configErrorText(configErrors.reportEnabled)}
                  errorId={configErrorId('reportEnabled')}
                />
                <NumberField
                  t={t}
                  id={REPORT_INTERVAL_FIELD_ID}
                  label={t('config.reportInterval')}
                  value={draft.reportInterval}
                  committedValue={data.config.reportInterval}
                  onCommit={(value) => { onPatch('reportInterval', value) }}
                  onCancel={() => { onDraft('reportInterval', data.config.reportInterval) }}
                  disabled={intervalDisabled}
                  max={REPORT_INTERVAL_MAX_SECONDS}
                  error={configErrors.reportInterval === undefined ? undefined : configErrorText(configErrors.reportInterval)}
                />
              </div>
              <div className={css.configGroup}>
                <span className={css.groupTitle}>{t('config.groupPayload')}</span>
                <ToggleField
                  label={t('config.includeTokens')}
                  checked={draft.includeTokens}
                  onChange={(value) => { onPatch('includeTokens', value) }}
                  disabled={reportingControlsDisabled}
                  error={configErrors.includeTokens === undefined ? undefined : configErrorText(configErrors.includeTokens)}
                  errorId={configErrorId('includeTokens')}
                />
                <ToggleField
                  label={t('config.includePrompts')}
                  checked={draft.includePrompts}
                  onChange={(value) => { onPatch('includePrompts', value) }}
                  disabled={reportingControlsDisabled}
                  error={configErrors.includePrompts === undefined ? undefined : configErrorText(configErrors.includePrompts)}
                  errorId={configErrorId('includePrompts')}
                />
              </div>
            </div>
          </div>
          <div className={css.configGroup}>
            <span className={css.groupTitle}>{t('config.groupDisplay')}</span>
            <SegmentedField
              label={t('config.digitGrouping')}
              value={draft.digitGrouping}
              options={[
                { value: 'thousand', label: t('config.digitGroupingThousand') },
                { value: 'myriad', label: t('config.digitGroupingMyriad') },
              ]}
              onChange={(value) => { onPatch('digitGrouping', value === 'myriad' ? 'myriad' : 'thousand') }}
              disabled={readOnly}
              error={configErrors.digitGrouping === undefined ? undefined : configErrorText(configErrors.digitGrouping)}
              errorId={configErrorId('digitGrouping')}
            />
            <ToggleField
              label={t('config.tableBorders')}
              checked={draft.tableBorders}
              onChange={(value) => { onPatch('tableBorders', value) }}
              disabled={readOnly}
              error={configErrors.tableBorders === undefined ? undefined : configErrorText(configErrors.tableBorders)}
              errorId={configErrorId('tableBorders')}
            />
          </div>
          <div className={css.configGroup}>
            <span className={css.groupTitle}>{t('config.groupDiagnostics')}</span>
            <ToggleField
              label={t('config.debug')}
              checked={draft.debug}
              onChange={(value) => { onPatch('debug', value) }}
              disabled={readOnly}
              error={configErrors.debug === undefined ? undefined : configErrorText(configErrors.debug)}
              errorId={configErrorId('debug')}
            />
          </div>
        </div>
      </section>
    </>
  )

  /* 主视图: 上报前提横幅 → 战绩 → 上报记录 */
  const mainView = (
    <>
      {/* 上报总开关关闭时, 凭证缺失、同账号异常与上报被拒等上报前提告警一律不显示; 重新开启后恢复 */}
      {activeRejected === null ? null : (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.rejectedTitle')}</span>
          {/* 服务端原文只留作悬停提示: 中文界面里直出英文整句属缺陷, 正文走与上报记录同源的分类文案 */}
          <span title={describeErrorText(activeRejected.message, activeRejected.kind)}>{t('status.rejectedDetail').replace('{reason}', describeErrorText(activeRejected.message, activeRejected.kind))}</span>
          <span>{t('status.queuedDetail').replace('{n}', String(data.transmission?.queued ?? 0))}</span>
        </div>
      )}

      {activeRejected === null && reportingEnabled && data.read.configured && !data.write.configured ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.writeSlotMissingTitle')}</span>
          <span>{t('status.writeSlotMissingDetail')}</span>
        </div>
      ) : null}

      {/* 两槽同账号是上报的前提: 未确认时给出说明, 确认不是同一账号时直接拦停上报 */}
      {activeRejected === null && reportingEnabled && data.sameAccount === 'different' ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.sameAccountDifferentTitle')}</span>
          <span>{t('status.queuedDetail').replace('{n}', String(data.transmission?.queued ?? 0))}</span>
        </div>
      ) : null}

      {activeRejected === null && reportingEnabled && data.configured && data.sameAccount === 'unknown' ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.sameAccountTitle')}</span>
          <span>{data.fromEnv
            ? t('status.sameAccountEnvDetail')
            : data.write.fromWakatimeCfg ? t('status.sameAccountCfgDetail') : t('status.sameAccountDetail')}</span>
        </div>
      ) : null}

      <section className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>{t('stats.title')}</h3>
          <div className={css.actions}>
            <span className={css.muted}>{cloudMeta}</span>
            <button
              type="button"
              className={compactButton}
              disabled={cloudState === 'syncing'}
              onClick={onSync}
            >
              {cloudState === 'syncing' ? t('cloud.syncing') : t('cloud.sync')}
            </button>
          </div>
        </div>
        <div className={css.tableScroll}>
          <table className={`${css.table} ${css.statsTable}`} data-bordered={bordered} aria-label={t('stats.title')}>
            <colgroup>
              <col />
              <col />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{t('stats.colMetric')}</th>
                <th scope="col">{t('stats.colValue')}</th>
                <th scope="col">{t('stats.colNote')}</th>
              </tr>
            </thead>
            <tbody>
              <MetricRows t={t} view={view} groupSize={groupSize} />
            </tbody>
          </table>
        </div>
      </section>

      <section className={css.section}>
        <div className={css.disclosure}>
          <button
            type="button"
            className={css.disclosureRow}
            aria-expanded={logsOpen}
            aria-label={logsOpen ? t('logs.collapse') : t('logs.expand')}
            onClick={onToggleLogs}
          >
            <Chevron className={css.chevron} />
            <span className={css.disclosureTitle}>{t('logs.title')}</span>
          </button>
          {/* 检测到 0.3.0 旧版数据时,在上报记录内容前给一行红字入口:点击即迁移,迁移成功后该行消失 */}
          {data.legacy === undefined ? null : (
            <button
              type="button"
              className={css.legacyRow}
              disabled={props.migrating}
              onClick={onMigrate}
            >
              {props.migrating ? t('logs.legacyMigrating') : t('logs.legacyHint')}
            </button>
          )}
          {logsOpen ? (
            <div className={css.disclosureBody}>
              {logsState === 'loading' && logs.length === 0 ? (
                <p className={css.muted} role="status">{t('logs.loading')}</p>
              ) : null}
              {logsState === 'error' ? (
                <div className={css.logsStatus} role="status">
                  <p className={css.error}>{t('logs.loadFailed') + failureSuffix(logsFailure ?? {}, t)}</p>
                  <button type="button" className={compactButton} onClick={onRefresh}>
                    {t('action.refresh')}
                  </button>
                </div>
              ) : null}
              {logsState === 'ready' && logs.length === 0 ? (
                <p className={css.muted}>{t('logs.empty')}</p>
              ) : null}
              {logs.length > 0 ? (
                <div className={css.tableScroll}>
                  <table className={`${css.table} ${css.logsTable}`} data-bordered={bordered} aria-label={t('logs.title')}>
                    <colgroup>
                      <col />
                      <col />
                      <col />
                      <col />
                      <col />
                    </colgroup>
                    <thead>
                      <tr>
                        <th scope="col">{t('logs.time')}</th>
                        <th scope="col">{t('logs.records')}</th>
                        <th scope="col">{t('logs.result')}</th>
                        <th scope="col">{t('logs.detail')}</th>
                        <th scope="col">{t('logs.action')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {/* 展示顺序:时间最近优先(后端下发时已按时间倒序, 前端不再翻转) */}
                      {logs.map((entry) => {
                        const timeText = formatTime(entry.time)
                        const stateText = logStateText(entry)
                        const countText = `${groupDigits(entry.count, groupSize)} ${entry.count === 1 ? t('logs.countOne') : t('logs.count')}`
                        return (
                          <tr key={entry.id}>
                            <td data-column="time" title={timeText}>{timeText}</td>
                            <td data-column="count" title={countText}>{countText}</td>
                            <td className={entry.ok ? css.ok : css.error} data-column="result" title={stateText}>{stateText}</td>
                            <td className={css.muted} data-column="detail">{logDetail(entry)}</td>
                            <td data-column="action">
                              {entry.state === 'failed' && entry.taskId !== undefined && entry.retryable !== false ? (
                                <button
                                  type="button"
                                  className={compactButton}
                                  disabled={props.retryingId !== undefined}
                                  onClick={() => { onRetry(entry.taskId as string) }}
                                >
                                  {props.retryingId === entry.taskId ? t('logs.retrying') : t('logs.retry')}
                                </button>
                              ) : null}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    </>
  )

  return (
    <>
      {toolbar}
      {readOnlyBanners}
      {configOpen ? configView : mainView}
    </>
  )
}

/* 战绩指标行:指标口径与格式化统一来自 src/metrics.ts;
   数位分隔符由配置项决定(千位 3 位一组 / 万位 4 位一组),数值列与备注一起生效 */
function MetricRows({ t, view, groupSize }: {
  t: PanelsProps['t']
  view: WebStatusResponse['stats']
  groupSize: number
}) {
  const aggregate = view.aggregate
  /* 平均输出速度:输出 TOKEN 总量 ÷ 思考总时长(秒)后向下取整 */
  const avgOutputSpeed = averageOutputSpeed(aggregate.outputTokens, aggregate.thinkingMs)
  const rows = [
    {
      metric: t('stats.promptChars'),
      value: groupDigits(aggregate.promptChars, groupSize),
      note: t('stats.promptEstimate').replace('{n}', groupDigits(aggregate.promptTokens, groupSize)),
    },
    {
      metric: t('stats.thinking'),
      value: formatThinkingDuration(aggregate.thinkingMs),
      note: t('stats.noteThinking'),
    },
    {
      metric: t('stats.outputTokens'),
      value: groupDigits(aggregate.outputTokens, groupSize),
      note: t('stats.noteOutput'),
    },
    {
      metric: t('stats.apiEffective'),
      value: groupDigits(effectiveTokens(aggregate), groupSize),
      note: t('stats.noteApiEffective'),
    },
    {
      metric: t('stats.cacheHitTokens'),
      value: groupDigits(aggregate.cacheReadTokens, groupSize),
      note: t('stats.noteCacheHitTokens'),
    },
    {
      metric: t('stats.avgOutputSpeed'),
      value: t('stats.tokenPerSecond').replace('{n}', groupDigits(avgOutputSpeed, groupSize)),
      note: t('stats.noteAvgOutputSpeed'),
    },
  ]
  return (
    <>
      {rows.map((row, index) => (
        <tr key={index}>
          <td data-column="metric">{row.metric}</td>
          {/* title 提供完整值入口; 数值换行时优先在千位分隔符后断开 */}
          <td data-column="value" title={row.value}><BreakableNumber text={row.value} /></td>
          <td data-column="note">{row.note}</td>
        </tr>
      ))}
    </>
  )
}

/* 数值换行时优先在千位分隔符后断开, 避免把数字从中间截断 */
function BreakableNumber({ text }: { text: string }) {
  const parts = text.split(',')
  if (parts.length === 1) return <>{text}</>
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index === 0 ? part : `,${part}`}
          {index < parts.length - 1 ? <wbr /> : null}
        </Fragment>
      ))}
    </>
  )
}

/* 开关行:标签文本与官方 Switch 形态的按钮(aria-checked 驱动开态) */
function ToggleField({ label, checked, onChange, disabled, error, errorId }: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  error?: string
  errorId?: string
}) {
  return (
    <div className={disabled === true ? `${css.field} ${css.fieldDisabled}` : css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={label}
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : errorId}
          className={css.switch}
          disabled={disabled}
          onClick={() => { onChange(!checked) }}
        >
          <span className={css.thumb} />
        </button>
      </div>
      {error === undefined ? null : <p className={css.error} id={errorId}>{error}</p>}
    </div>
  )
}

/* 数字输入行: 本地草稿只在失焦/回车提交; 非法值留在输入框并显示字段错误, Escape 取消回到已生效值 */
function NumberField({ t, id, label, value, committedValue, onCommit, onCancel, disabled, max, error }: {
  t: PanelsProps['t']
  id: string
  label: string
  value: number
  committedValue: number
  onCommit: (value: number) => void
  onCancel: () => void
  disabled?: boolean
  /* 上界: 与服务端同一常量, 越界值不提交(否则只会拿回一条保存失败) */
  max?: number
  error?: string
}) {
  const [raw, setRaw] = useState(String(value))
  const [focused, setFocused] = useState(false)
  const [localError, setLocalError] = useState<'invalid' | 'tooLarge' | undefined>(undefined)
  const committedRaw = Number.isFinite(committedValue) ? String(committedValue) : ''
  /* 未聚焦且没有待修正的非法草稿时跟随服务端值; 非法草稿保留在输入框里供用户修改 */
  useEffect(() => {
    if (focused || localError !== undefined) return
    setRaw(Number.isFinite(value) ? String(value) : '')
  }, [value, focused, localError])

  const commit = (next: string): void => {
    const trimmed = next.trim()
    const parsed = Number(trimmed)
    /* 必须是 1 起的整数且不超过上界: 非法值就地显示错误, 不产生一次必然失败的请求 */
    if (trimmed === '' || !Number.isInteger(parsed) || parsed < 1) {
      setLocalError('invalid')
      return
    }
    if (max !== undefined && parsed > max) {
      setLocalError('tooLarge')
      return
    }
    setLocalError(undefined)
    setRaw(String(parsed))
    onCommit(parsed)
  }

  const localErrorText = localError === 'invalid'
    ? t('config.numberInvalid')
    : localError === 'tooLarge'
      ? t('config.numberTooLarge').replace('{max}', String(max ?? ''))
      : undefined
  const errorText = localErrorText ?? error
  const errorId = `${id}-error`

  return (
    <div className={disabled === true ? `${css.field} ${css.fieldDisabled}` : css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <input
          id={id}
          className={`${css.input} ${css.inputNarrow}`}
          type="number"
          min={1}
          max={max}
          aria-label={label}
          aria-invalid={errorText !== undefined}
          aria-describedby={errorText === undefined ? undefined : errorId}
          disabled={disabled}
          value={raw}
          onChange={(event) => {
            setRaw(event.target.value)
            setLocalError(undefined)
          }}
          onFocus={() => { setFocused(true) }}
          onBlur={(event) => {
            setFocused(false)
            commit(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              const dirty = raw !== committedRaw || localError !== undefined
              if (!dirty) return
              /* 取消草稿回到服务端已生效值, 并阻止配置级 Escape 关闭视图 */
              event.preventDefault()
              event.stopPropagation()
              setLocalError(undefined)
              setRaw(committedRaw)
              onCancel()
              return
            }
            if (event.key !== 'Enter') return
            commit(event.currentTarget.value)
          }}
        />
      </div>
      {errorText === undefined ? null : <p className={css.error} id={errorId}>{errorText}</p>}
    </div>
  )
}

/* 折叠指示图标:官方 DisclosureRow 的 16px 盒内 14px 折角(描边用 currentColor) */
function Chevron({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 6.5 8 10.5 12 6.5"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function fromConfig(config: WebStatusResponse['config']): ConfigDraft {
  return {
    enabled: config.enabled,
    reportInterval: config.reportInterval,
    reportEnabled: config.reportEnabled,
    includeTokens: config.includeTokens,
    includePrompts: config.includePrompts,
    debug: config.debug,
    tableBorders: config.tableBorders,
    digitGrouping: config.digitGrouping,
  }
}

/* 档位切换条:滑块式二选一控件(radiogroup 语义,选中档由滑块指示,支持键盘聚焦与空格切换) */
function SegmentedField({ label, value, options, onChange, disabled, error, errorId }: {
  label: string
  value: string
  options: readonly { value: string, label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
  error?: string
  errorId?: string
}) {
  const activeIndex = Math.max(0, options.findIndex((option) => option.value === value))
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  const describedByIds = [error === undefined ? undefined : errorId]
    .filter((item) => item !== undefined && item !== '')
    .join(' ')
  return (
    <div className={disabled === true ? `${css.field} ${css.fieldDisabled}` : css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <div
          className={css.segmented}
          role="radiogroup"
          aria-label={label}
          aria-invalid={error !== undefined}
          aria-describedby={describedByIds === '' ? undefined : describedByIds}
          style={{ '--segment-count': options.length, '--segment-index': activeIndex } as CSSProperties}
          onKeyDown={(event) => {
            /* 方向键按档位移动选择:与原生 radio 组的键盘行为一致 */
            const step = event.key === 'ArrowRight' || event.key === 'ArrowDown'
              ? 1
              : (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0)
            if (step === 0) return
            event.preventDefault()
            const nextIndex = (activeIndex + step + options.length) % options.length
            const next = options[nextIndex]
            if (next === undefined) return
            onChange(next.value)
            /* 选中项改变后 tabIndex 也变了: 焦点必须跟着移过去, 否则下一次 Tab 会跳过整组 */
            buttons.current[nextIndex]?.focus()
          }}
        >
          <span className={css.segmentKnob} aria-hidden="true" />
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              ref={(element) => { buttons.current[options.indexOf(option)] = element }}
              role="radio"
              aria-checked={option.value === value}
              tabIndex={option.value === value ? 0 : -1}
              className={css.segment}
              data-active={option.value === value}
              disabled={disabled}
              onClick={() => { onChange(option.value) }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {error === undefined ? null : <p className={css.error} id={errorId}>{error}</p>}
    </div>
  )
}

/* 日期格式:yyyy-MM-dd HH:mm:ss+HH:mm(本地时区) */
function formatTime(millis: number): string {
  const date = new Date(millis)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}
