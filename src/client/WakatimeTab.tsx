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

import { useEffect, useRef, useState } from 'react'
import { detectSlotCredential } from '../credential-format'
import type { CredentialRejectReason, CredentialSlot } from '../credential-format'
import type { CSSProperties, MutableRefObject } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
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

/** 保存结果提示(info 为中性提示:操作已受理但本轮未完成) */
interface Notice {
  kind: 'ok' | 'error' | 'info'
  text: string
}

/* 路由与宿主共用同一份常量,避免两侧各自维护字符串导致漂移 */
const STATUS_PATH = WEB_STATUS_PATH
const CONFIG_PATH = WEB_CONFIG_PATH
const CREDENTIAL_PATH = WEB_CREDENTIAL_PATH
const CREDENTIAL_CLEAR_PATH = WEB_CREDENTIAL_CLEAR_PATH
const LOGS_PATH = WEB_LOGS_PATH
const SYNC_PATH = WEB_SYNC_PATH
const RETRY_PATH = WEB_RETRY_PATH
const MIGRATE_PATH = WEB_MIGRATE_PATH

/** 清除确认与提示停留时长:与官方 Toast 默认一致(1000ms 淡出另计) */
const CONFIRM_MS = 3000
const NOTICE_MS = 3000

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
  const [syncError, setSyncError] = useState<string | undefined>(undefined)
  /* 正在重试的失败任务标识:在途期间禁用其它重试按钮,避免重复提交 */
  const [retryingId, setRetryingId] = useState<string | undefined>(undefined)
  /* 旧版数据迁移在途:期间禁用迁移入口 */
  const [migrating, setMigrating] = useState(false)
  /* 清除凭证二次确认(3 秒内点击确认,超时回归) */
  const [clearConfirm, setClearConfirm] = useState(false)
  /* 配置视图开关(右上角按钮切换 tab 内容,ESC 切回主视图) */
  const [configOpen, setConfigOpen] = useState(false)
  const configToggleRef = useRef<HTMLButtonElement | null>(null)

  /* 清除确认超时回归 */
  useEffect(() => {
    if (!clearConfirm) return
    const timer = setTimeout(() => { setClearConfirm(false) }, CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [clearConfirm])

  /* 切回主视图后焦点回到切换按钮(首次挂载不抢焦点) */
  const configFocusReady = useRef(false)
  useEffect(() => {
    if (!configFocusReady.current) {
      configFocusReady.current = true
      return
    }
    if (!configOpen) configToggleRef.current?.focus()
  }, [configOpen])

  /* ESC 切回主视图(捕获阶段监听并阻断继续传播,避免宿主同时响应) */
  useEffect(() => {
    if (!configOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setConfigOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [configOpen])

  /* 清除已保存凭证(回退未配置;本地战绩保留)并刷新状态 */
  const clearCredentials = (): void => {
    if (!clearConfirm) {
      setClearConfirm(true)
      return
    }
    setClearConfirm(false)
    fetch(CREDENTIAL_CLEAR_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as WebCredentialClearResponse
        if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
        clearSynced()
        setCloudState('idle')
        /* 被环境变量占住的槽位清不掉, 其余已清: 明确点名, 否则用户以为全清了 */
        const skipped = body.skipped ?? []
        const fallbackWrite = data?.write.fromWakatimeCfg === true
        setNotice(skipped.length === 0
          ? { kind: 'ok', text: fallbackWrite ? t('credential.clearedWithFallback') : t('credential.cleared') }
          : { kind: 'info', text: t('credential.clearSkipped') + ': ' + skipped.map((slot) => (slot === 'write' ? t('status.slotWrite') : t('status.slotRead'))).join(' / ') })
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        const code = error instanceof Error ? error.message : ''
        /* 只读态, 落盘失败与凭证被拒是不同原因, 不能都说成"清除失败, 请稍后重试" */
        if (code === 'config_readonly') {
          setNotice({ kind: 'error', text: t('credential.errConfigReadonly') })
          return
        }
        if (code === 'persist_failed') {
          setNotice({ kind: 'error', text: t('credential.errPersistFailed') })
          return
        }
        setNotice({
          kind: 'error',
          text: code === 'env_locked' ? t('credential.errEnvLocked') : t('credential.clearFailed'),
        })
      })
  }

  /* 云端同步:向小后端拉取 summaries AI 聚合(force 为手动刷新,跳过两侧缓存);
     服务端把结果写入本地数据的云端快照并返回解析好的战绩视图,前端直接替换展示数据 */
  const syncCloud = (force = false): void => {
    /* 重入守卫: 在途同步未结算时忽略新的触发(定时刷新与手动按钮都可能命中) */
    if (!force && cloudState === 'syncing') return
    setCloudState('syncing')
    /* 强制刷新走自定义请求头而非查询参数: 查询参数会触发跨源请求,
       而浏览器对跨源子资源请求不带 Origin, 小后端会一律拒绝 */
    fetch(SYNC_PATH, {
      cache: 'no-store',
      /* 标识头是服务端要求: 跨站子资源请求带不了自定义头, 这条同步才能只被本界面触发 */
      headers: { [SYNC_CLIENT_HEADER]: '1', ...(force ? { [SYNC_FORCE_HEADER]: '1' } : {}) },
    })
      .then((response) => response.json() as Promise<WebSyncResponse>)
      .then((result) => {
        if (result.ok && result.data) {
          markSynced()
          setData((previous) => (previous ? { ...previous, stats: result.data as WebStatusResponse['stats'] } : previous))
          setCloudState('idle')
          setSyncError(undefined)
        } else {
          setCloudState('error')
          setSyncError(result.error === 'credential not configured'
            ? t('cloud.errNoCredential')
            : result.error === 'credential rejected' ? t('cloud.errRejected') : t('cloud.errFailed'))
        }
      })
      .catch(() => {
        setCloudState('error')
        setSyncError(t('cloud.errFailed'))
      })
  }

  /* 上报记录:失败行手动重试(移回推送队列并立即尝试一轮) */
  const retryLog = (id: string): void => {
    if (retryingId !== undefined) return
    setRetryingId(id)
    fetch(RETRY_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
      .then(async (response) => {
        if (response.status === 404) {
          /* 任务已不在列表属中性状态而非失败: 用 info, 免得用户以为出错 */
          setNotice({ kind: 'info', text: t('logs.retryUnavailable') })
          return
        }
        if (response.status === 503) {
          /* 已放回队列但本轮没投递成功: 提示待自动重试, 不当作失败也不当作已重试 */
          setNotice({ kind: 'info', text: t('logs.retryBusy') })
          setTick((value) => value + 1)
          return
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        /* 网络层失败只有技术原文, 这里补本地化前缀, 细节留在冒号后便于排查 */
        setNotice({ kind: 'error', text: t('logs.retryFailed') + transportSuffix((error as Error).message) })
      })
      .finally(() => { setRetryingId(undefined) })
  }

  /* 迁移检测到的旧版数据(界面上点击红字提示触发): 成功后刷新战绩与上报记录, 红字随之消失 */
  const migrateLegacy = (): void => {
    if (migrating) return
    setMigrating(true)
    fetch(MIGRATE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as WebMigrateResponse
        if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
        /* 迁移后战绩与旧队列都已并入, 云端缓存不再代表本地累计量 */
        clearSynced()
        setCloudState('idle')
        setNotice({ kind: 'ok', text: t('logs.legacyDone') })
        setTick((value) => value + 1)
      })
      .catch(() => { setNotice({ kind: 'error', text: t('logs.legacyFailed') }) })
      .finally(() => { setMigrating(false) })
  }

  /* 凭证操作错误码直接映射为字典文案 */
  const credentialErrorText = (code: string | undefined): string => {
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

  /* 拉取状态与上报日志;已配置且本地无云端缓存时才同步 */
  const reload = (): void => {
    const seq = reloadSeq.current + 1
    reloadSeq.current = seq
    setLoadError(undefined)
    fetch(STATUS_PATH, { cache: 'no-store', headers: { [SYNC_CLIENT_HEADER]: '1' } })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json() as Promise<WebStatusResponse>
      })
      .then((next) => {
        if (seq !== reloadSeq.current) return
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
        if (seq !== reloadSeq.current) return
        setLoadError((error as Error).message)
        /* 已有数据时刷新失败也要让用户看见, 否则会以为界面是最新的 */
        if (data !== null) setNotice({ kind: 'error', text: t('state.loadFailed') })
      })
    fetch(LOGS_PATH, { cache: 'no-store', headers: { [SYNC_CLIENT_HEADER]: '1' } })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json()
        /* 后端异常时回的是 { ok:false } 对象: 非数组一律不替换, 避免渲染层崩溃 */
        return Array.isArray(body) ? body as readonly WebLogEntry[] : null
      })
      .then((next) => {
        /* 与状态请求同一序号: 过期响应的记录不覆盖新状态 */
        if (seq !== reloadSeq.current) return
        if (next !== null) setLogs(next)
      })
      .catch(() => { /* 保留上一次拿到的记录 */ })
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

  /* 取值非法时把服务端指出的字段名接到提示后面, 便于直接定位是哪一项;
     逐项写字面键而不是查表, 让文案校验脚本能看到具体键 */
  const invalidValueSuffix = (message: string): string => {
    switch (message.split('|')[1] ?? '') {
      case 'enabled': return `: ${t('config.enabled')}`
      case 'reportInterval': return `: ${t('config.reportInterval')}`
      case 'reportEnabled': return `: ${t('config.reportEnabled')}`
      case 'includeTokens': return `: ${t('config.includeTokens')}`
      case 'includePrompts': return `: ${t('config.includePrompts')}`
      case 'debug': return `: ${t('config.debug')}`
      case 'tableBorders': return `: ${t('config.tableBorders')}`
      case 'digitGrouping': return `: ${t('config.digitGrouping')}`
      default: return ''
    }
  }

  /* 传输层失败只保留语言中立的 HTTP 状态码: "Failed to fetch" 与 "unexpected status payload"
     这类英文技术原文不再拼进中文句子, 需要原文时看宿主日志 */
  const transportSuffix = (message: string): string => {
    const matched = /^HTTP (\d{3})$/.exec(message.trim())
    return matched === null ? '' : ` (HTTP ${matched[1]})`
  }

  /* 提示停留后自动消失(与官方 Toast 的 3000ms 停留 + 1000ms 淡出一致) */
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => { setNotice(undefined) }, NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const patch = (key: keyof ConfigDraft, value: ConfigDraft[keyof ConfigDraft]): void => {
    /* 与"服务端已生效的值"比较: 数字字段先在草稿改值再提交, 拿草稿比较会把提交全部短路掉 */
    /* 该键有未落定的提交时不走短路: 否则开关快速连点会被旧的服务端值挡回, 表现为点了没反应 */
    if (!pendingPatch.current.has(key) && data !== null && (data.config as ConfigDraft)[key] === value) return
    pendingPatch.current.add(key)
    setDraft((previous) => (previous ? { ...previous, [key]: value } : previous))
    setNotice(undefined)
    /* 单键写入,小后端即时应用并持久化:配置改动无需保存按钮 */
    fetch(CONFIG_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [key]: value }),
    })
      .then(async (response) => {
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
        /* 服务端已按新配置重算战绩与展示项, 刷新状态使主视图同步 */
        pendingPatch.current.delete(key)
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        const message = (error as Error).message
        const text = message === 'config_readonly'
          ? t('config.errReadonly')
          : message.startsWith('invalid_value')
            ? t('config.invalidValue') + invalidValueSuffix(message)
            : t('config.saveFailed') + transportSuffix(message)
        setNotice({ kind: 'error', text })
        /* 写入失败:重新拉取状态,使草稿回到服务端已生效的值 */
        pendingPatch.current.delete(key)
        setTick((value) => value + 1)
      })
  }

  /* 数字字段输入过程只更新草稿,避免中间值(如 1)即时生效 */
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
      setNotice({ kind: 'error', text: credentialErrorText(detection.reason === 'unknown' ? 'unknown_format' : detection.reason) })
      return
    }
    setSavingSlot(slot)
    setNotice(undefined)
    /* 服务端错误码已映射成整句本地化文案, 只有网络层失败才需要再加前缀 */
    let localized = false
    fetch(CREDENTIAL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot, secret: value }),
    })
      .then(async (response) => {
        const result = await response.json() as WebCredentialResponse
        if (!response.ok || !result.ok) {
          localized = true
          throw new Error(credentialErrorText(result.error))
        }
        return result
      })
      .then((result) => {
        setSlotInputs((previous) => ({ ...previous, [slot]: '' }))
        const saved = result.replaced ? t('credential.replaced') : t('credential.added')
        /* 另一槽还空着时上报仍暂停, 提示里说清楚, 别让用户以为已经修好 */
        setNotice(result.paired === false
          ? { kind: 'info', text: saved + ' · ' + t('credential.partial') }
          : { kind: 'ok', text: saved })
        /* 换了账号:同步节流与错误态重置,下次按新令牌重新同步 */
        clearSynced()
        setCloudState('idle')
        setTick((value) => value + 1)
      })
      .catch((error: unknown) => {
        const message = (error as Error).message
        setNotice({ kind: 'error', text: localized ? message : t('credential.saveFailed') + transportSuffix(message) })
      })
      .finally(() => { setSavingSlot(undefined) })
  }

  return (
    <div className={css.tab}>
      <div className={css.column}>
        <div className={css.content}>
          {loadError !== undefined && data === null ? (
            <div role="status">
              <p className={css.error}>
                {t('state.loadFailed')}
                {transportSuffix(loadError ?? '')}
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
              cloudState={cloudState}
              syncError={syncError}
              retryingId={retryingId}
              migrating={migrating}
              slotInputs={slotInputs}
              savingSlot={savingSlot}
              clearConfirm={clearConfirm}
              configOpen={configOpen}
              configToggleRef={configToggleRef}
              describeErrorText={describeErrorText}
              onToggleLogs={() => { setLogsOpen(!logsOpen) }}
              onToggleConfig={() => { setConfigOpen(!configOpen) }}
              onRefresh={() => { setTick((value) => value + 1) }}
              onSync={() => { syncCloud(true) }}
              onRetry={retryLog}
              onMigrate={migrateLegacy}
              onClearCredentials={clearCredentials}
              onSlotInput={(slot, value) => { setSlotInputs((previous) => ({ ...previous, [slot]: value })) }}
              onSaveSlot={saveCredential}
              onPatch={patch}
              onDraft={draftOnly}
            />
          )}
        </div>
      </div>

      {notice ? (
        <div className={css.toast} role="status" data-kind={notice.kind}>
          <span className={css.toastDot} aria-hidden="true" />
          <span className={css.toastText}>{notice.text}</span>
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
  cloudState: 'idle' | 'syncing' | 'error'
  syncError?: string
  retryingId?: string
  /* 旧版数据迁移进行中(迁移按钮在此期间禁用) */
  migrating: boolean
  /* 两槽输入框内容与在途保存的槽位 */
  slotInputs: Record<CredentialSlot, string>
  savingSlot?: CredentialSlot
  clearConfirm: boolean
  configOpen: boolean
  configToggleRef: MutableRefObject<HTMLButtonElement | null>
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

/**
 * 渲染主视图(只读账号状态 + 战绩 → 上报记录)或配置视图(凭证管理 → 上报参数)。
 * 战绩为独立表格;分区之间用分隔线区分,不自建卡片;
 * 右上角按钮在两个视图之间切换 tab 内容(ESC 切回主视图)。
 * @param props - 数据、草稿与回调集合。
 * @returns 当前视图内容。
 */
function WakatimePanels(props: PanelsProps) {
  const { t, data, draft, logs, logsOpen, cloudState, syncError } = props
  const { slotInputs, savingSlot, clearConfirm } = props
  const { configOpen, configToggleRef } = props
  const { describeErrorText, onToggleLogs, onRefresh, onSync, onRetry, onMigrate, onClearCredentials, onToggleConfig } = props
  const { onSlotInput, onSaveSlot, onPatch, onDraft } = props
  /* 战绩视图由服务端解析:本地累计量已与云端快照逐项取最大 */
  const view = data.stats  /* 表格边框:配置项驱动(默认开启),关闭时退回仅横向分隔线的观感 */
  const bordered = draft.tableBorders ? 'true' : 'false'
  /* 数值展示的每组位数:千位 3 位、万位 4 位(两者都用英文逗号分隔) */
  const groupSize = DIGIT_GROUP_SIZES[draft.digitGrouping]
  const syncFailure = cloudState === 'error' ? (syncError ?? t('cloud.failed')) : ''
  const cloudMeta = view.cloud
    ? `${t('cloud.syncedAt')}: ${formatTime(view.cloud.syncedAt)}${syncFailure === '' ? '' : ` · ${syncFailure}`}`
    : (syncFailure === '' ? t('cloud.never') : syncFailure)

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
     凭证被服务端拒绝时这里改为告警态, 否则令牌失效期间仍显示"已配置"的绿色标签 */
  const rejected = data.transmission?.rejected ?? null
  const accountStatus = (
    <span className={css.statusLine}>
      <span className={css.tag} data-tone={rejected !== null ? 'danger' : data.configured ? 'success' : 'outline'}>
        {rejected !== null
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
  ) => (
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
      {errorText === undefined ? null : <p className={css.error}>{errorText}</p>}
      <span className={css.muted}>{hint}</span>
    </div>
  )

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
      {/* 两槽必须同属一个账号这条前提写在区头: 输入框下方只留一行官网地址 */}
      <p className={css.muted}>{t('credential.hintSameAccount')}</p>
      {data.username === undefined ? null : (
        <p className={css.muted}>
          {t('status.account')}
          {': '}
          {data.username}
        </p>
      )}
      {slotField(
        'write',
        data.write,
        t('credential.slotWrite'),
        t('credential.placeholderApiKey'),
        API_KEY_PAGE_URL,
        slotInputs.write,
        writeDetection.ok,
        writeInputError,
      )}
      {slotField(
        'read',
        data.read,
        t('credential.slotRead'),
        t('credential.placeholderOauth'),
        OAUTH_TOKEN_PAGE_URL,
        slotInputs.read,
        readDetection.ok,
        readInputError,
      )}
    </section>
  )

  /* 配置视图:直接切换 tab 内容(不另起浮层) */
  if (configOpen) {
    return (
      <>
        <div className={css.toolbar}>{toggleButton}</div>
        {credentialSection}
        <section className={css.section}>
          <div className={css.sectionHead}>
            <h3 className={css.sectionTitle}>{t('config.title')}</h3>
            <span className={css.muted}>{t('config.instantHint')}</span>
          </div>
          <div className={css.configGrid}>
            <div className={css.configGroup}>
              <span className={css.groupTitle}>{t('config.groupReporting')}</span>
              <ToggleField
                label={t('config.enabled')}
                checked={draft.enabled}
                onChange={(value) => { onPatch('enabled', value) }}
                disabled={data.readOnly === true}
              />
              <ToggleField
                label={t('config.reportEnabled')}
                checked={draft.reportEnabled}
                onChange={(value) => { onPatch('reportEnabled', value) }}
                disabled={data.readOnly === true}
              />
              <NumberField
                label={t('config.reportInterval')}
                value={draft.reportInterval}
                onChange={(value) => { onDraft('reportInterval', value) }}
                onCommit={(value) => { onPatch('reportInterval', value) }}
                disabled={data.readOnly === true}
                max={REPORT_INTERVAL_MAX_SECONDS}
              />
            </div>
            <div className={css.configGroup}>
              <span className={css.groupTitle}>{t('config.groupPayload')}</span>
              <ToggleField
                label={t('config.includeTokens')}
                checked={draft.includeTokens}
                onChange={(value) => { onPatch('includeTokens', value) }}
                disabled={data.readOnly === true}
              />
              <ToggleField
                label={t('config.includePrompts')}
                checked={draft.includePrompts}
                onChange={(value) => { onPatch('includePrompts', value) }}
                disabled={data.readOnly === true}
              />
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
                disabled={data.readOnly === true}
              />
              <ToggleField
                label={t('config.tableBorders')}
                checked={draft.tableBorders}
                onChange={(value) => { onPatch('tableBorders', value) }}
                disabled={data.readOnly === true}
              />
            </div>
            <div className={css.configGroup}>
              <span className={css.groupTitle}>{t('config.groupDiagnostics')}</span>
              <ToggleField
                label={t('config.debug')}
                checked={draft.debug}
                onChange={(value) => { onPatch('debug', value) }}
                disabled={data.readOnly === true}
              />
            </div>
          </div>
        </section>

      </>
    )
  }

  return (
    <>
      <div className={css.toolbar}>{accountStatus}{toggleButton}</div>

      {rejected === null ? null : (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.rejectedTitle')}</span>
          {/* 服务端原文只留作悬停提示: 中文界面里直出英文整句属缺陷, 正文走与上报记录同源的分类文案 */}
          <span title={describeErrorText(rejected.message, rejected.kind)}>{t('status.rejectedDetail').replace('{reason}', describeErrorText(rejected.message, rejected.kind))}</span>
          <span>{t('status.queuedDetail').replace('{n}', String(data.transmission?.queued ?? 0))}</span>
        </div>
      )}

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

      {rejected === null && data.read.configured && !data.write.configured ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.writeSlotMissingTitle')}</span>
          <span>{t('status.writeSlotMissingDetail')}</span>
        </div>
      ) : null}

      {/* 两槽同账号是上报的前提: 未确认时给出说明, 确认不是同一账号时直接拦停上报 */}
      {rejected === null && data.sameAccount === 'different' ? (
        <div className={css.banner} role="status">
          <span className={css.bannerTitle}>{t('status.sameAccountDifferentTitle')}</span>
          <span>{t('status.queuedDetail').replace('{n}', String(data.transmission?.queued ?? 0))}</span>
        </div>
      ) : null}

      {rejected === null && data.configured && data.sameAccount === 'unknown' ? (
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
            <span className={css.muted}>
              {cloudMeta}{' · '}{t('cloud.range')}
            </span>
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
              {logs.length === 0
                ? <p className={css.muted}>{t('logs.empty')}</p>
                : (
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
                      {logs.map((entry) => (
                        <tr key={entry.id}>
                          <td>{formatTime(entry.time)}</td>
                          <td>{groupDigits(entry.count, groupSize)} {entry.count === 1 ? t('logs.countOne') : t('logs.count')}</td>
                          <td className={entry.ok ? css.ok : css.error}>{logStateText(entry)}</td>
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
                      ))}
                    </tbody>
                  </table>
                )}
            </div>
          ) : null}
        </div>
      </section>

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
  return (
    <>
      <tr>
        <td data-column="metric">{t('stats.promptChars')}</td>
        <td data-column="value">{groupDigits(aggregate.promptChars, groupSize)}</td>
        <td data-column="note">{t('stats.promptEstimate').replace('{n}', groupDigits(aggregate.promptTokens, groupSize))}</td>
      </tr>
      <tr>
        <td data-column="metric">{t('stats.thinking')}</td>
        <td data-column="value">{formatThinkingDuration(aggregate.thinkingMs)}</td>
        <td data-column="note">{t('stats.noteThinking')}</td>
      </tr>
      <tr>
        <td data-column="metric">{t('stats.outputTokens')}</td>
        <td data-column="value">{groupDigits(aggregate.outputTokens, groupSize)}</td>
        <td data-column="note">{t('stats.noteOutput')}</td>
      </tr>
      <tr>
        <td data-column="metric">{t('stats.apiEffective')}</td>
        <td data-column="value">{groupDigits(effectiveTokens(aggregate), groupSize)}</td>
        <td data-column="note">{t('stats.noteApiEffective')}</td>
      </tr>
      <tr>
        <td data-column="metric">{t('stats.cacheHitTokens')}</td>
        <td data-column="value">{groupDigits(aggregate.cacheReadTokens, groupSize)}</td>
        <td data-column="note">{t('stats.noteCacheHitTokens')}</td>
      </tr>
      <tr>
        <td data-column="metric">{t('stats.avgOutputSpeed')}</td>
        <td data-column="value">{t('stats.tokenPerSecond').replace('{n}', groupDigits(avgOutputSpeed, groupSize))}</td>
        <td data-column="note">{t('stats.noteAvgOutputSpeed')}</td>
      </tr>
    </>
  )
}

/* 开关行:标签文本与官方 Switch 形态的按钮(aria-checked 驱动开态) */
function ToggleField({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  return (
    <div className={css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={label}
          className={css.switch}
          disabled={disabled}
          onClick={() => { onChange(!checked) }}
        >
          <span className={css.thumb} />
        </button>
      </div>
    </div>
  )
}

/* 数字输入行:标签文本与官方形态输入框;
   输入过程只回传草稿值,失焦或回车才回传提交值(避免中间值即时生效) */
function NumberField({ label, value, onChange, onCommit, disabled, max }: {
  label: string
  value: number
  onChange: (value: number) => void
  onCommit: (value: number) => void
  disabled?: boolean
  /* 上界: 与服务端同一常量, 越界值不提交(否则只会拿回一条保存失败) */
  max?: number
}) {
  /* 本地草稿为字符串: 允许输入框被清空、允许输入过程中的中间值,
     空值或非法值只影响草稿, 失焦/回车时回滚到服务端已生效的值 */
  const [raw, setRaw] = useState(String(value))
  const [editing, setEditing] = useState(false)
  const [focused, setFocused] = useState(false)
  /* 编辑中且仍持有焦点时不跟随服务端值刷新, 否则正在输入的内容会被覆盖;
     焦点离开后(或从未编辑时)一律对齐服务端已生效的值 */
  useEffect(() => {
    if (editing && focused) return
    setRaw(Number.isFinite(value) ? String(value) : '')
  }, [value, editing, focused])

  const commit = (next: string): void => {
    setEditing(false)
    const parsed = Number(next)
    /* 必须是 1 起的整数且不超过上界: 小数与越界值在提交前就回滚, 不产生一次必然失败的请求 */
    if (next.trim() === '' || !Number.isInteger(parsed) || parsed < 1 || (max !== undefined && parsed > max)) {
      /* 非法或空: 回滚到服务端已生效的值 */
      setRaw(Number.isFinite(value) ? String(value) : '')
      return
    }
    setRaw(String(parsed))
    onCommit(parsed)
  }

  return (
    <div className={css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <input
          className={`${css.input} ${css.inputNarrow}`}
          type="number"
          min={1}
          max={max}
          aria-label={label}
          disabled={disabled}
          value={raw}
          onChange={(event) => {
            const next = event.target.value
            setEditing(true)
            setRaw(next)
            const parsed = Number(next)
            /* 非法值只停在本地草稿, 不回传: 否则失焦回滚时会以被污染的草稿为目标,
               输入框停在越界值上, 而服务端从未收到过它 */
            if (next === '' || !Number.isInteger(parsed) || parsed < 1 || (max !== undefined && parsed > max)) return
            onChange(parsed)
          }}
          onFocus={() => {
            setEditing(true)
            setFocused(true)
          }}
          onBlur={(event) => {
            setFocused(false)
            commit(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              /* 放弃草稿回到服务端已生效的值 */
              setEditing(false)
              setRaw(Number.isFinite(value) ? String(value) : '')
              return
            }
            if (event.key !== 'Enter') return
            commit(event.currentTarget.value)
          }}
        />
      </div>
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
function SegmentedField({ label, value, options, onChange, disabled }: {
  label: string
  value: string
  options: readonly { value: string, label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const activeIndex = Math.max(0, options.findIndex((option) => option.value === value))
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  return (
    <div className={css.field}>
      <div className={css.row}>
        <span className={css.fieldLabel}>{label}</span>
        <div
          className={css.segmented}
          role="radiogroup"
          aria-label={label}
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
