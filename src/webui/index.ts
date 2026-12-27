/*
 * Web UI 后端路由(小后端)
 * 作者: JularDepick
 *
 * 在 dsh host webserver 服务上注册接口(仅 web profile 提供该服务),
 * 前端只与本后端通信,敏感操作一律由本端代理:
 * - GET  /api/wakatime/status   认证状态(不含明文)+ 配置 + 战绩视图
 * - POST /api/wakatime/config   写入 Web 可编辑配置项
 * - POST /api/wakatime/credential        保存或更换某一槽的凭证(验证后覆盖, 不回显)
 * - POST /api/wakatime/credential/clear  清除已保存凭证(带 slot 只清该槽, 缺省清两槽; 本地数据保留)
 * - GET  /api/wakatime/logs     上报记录(失败任务附可重试标识;含其它进程写入的记录)
 * - POST /api/wakatime/retry    手动重试一条失败推送任务
 * - GET  /api/wakatime/sync     云端 AI 聚合(写入本地数据,带缓存,强制刷新请求头跳过缓存)
 * - POST /api/wakatime/migrate  迁移检测到的 0.3.0 旧版数据(界面上的红字提示触发)
 * 战绩合并(本地与云端取最大)统一在本端完成, 前端只渲染结果。
 * 密钥安全边界: 明文凭证只在本端内部使用,任何响应都不回显, 只下发打码值。
 * 服务缺失(CLI profile)时自动跳过,不阻塞插件;服务出现/销毁经
 * internal/service 事件跟随,注册随插件卸载自动清理。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AuthManager } from '../auth'
import type { ConfigManager } from '../config-manager'
import { SYNC_CLIENT_HEADER, SYNC_FORCE_HEADER, WEB_CONFIG_PATH, WEB_CREDENTIAL_CLEAR_PATH, WEB_CREDENTIAL_PATH, WEB_LOGS_PATH, WEB_MIGRATE_PATH, WEB_RETRY_PATH, WEB_STATUS_PATH, WEB_SYNC_PATH } from '../constants'
import { ConfigReadOnlyError, CredentialInputError } from '../errors'
import type { HeartbeatEngine, ReportEntry } from '../heartbeat'
import { trimReportLog } from '../heartbeat/compress'
import type { LocalStore } from '../local-store'
import { resolveStatsView } from '../local-store'
import type { RuntimeConfig, WebConfigPatch } from '../runtime-config'
import { validateConfigPatch } from '../runtime-config'
import type { CloudSync } from '../sync'
import type { WebConfigResponse, WebCredentialClearPayload, WebCredentialClearResponse, WebCredentialPayload, WebCredentialResponse, WebLogEntry, WebMigrateResponse, WebRetryPayload, WebRetryResponse, WebSlotStatus, WebStatusResponse, WebSyncResponse } from './types'

export interface WebUiDeps {
  runtimeConfig: RuntimeConfig
  /* 配置管理器: 只读运行态与落盘失败需要区分给界面(否则一律显示"凭证无效") */
  configManager: ConfigManager
  auth: AuthManager
  heartbeat: HeartbeatEngine
  sync: CloudSync
  store: LocalStore
  /* 迁移旧版数据并回灌战绩与待发送队列(由插件入口注入: 只有它同时持有 StatsTracker 与推送引擎) */
  migrate: () => Promise<boolean>
  /* 告警日志(凭证落盘失败等内部异常在此留痕, 不回给浏览器) */
  logger?: { warn?: (message: string) => void }
}

/* webserver 服务最小面(避免引入 host 包类型依赖) */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/* 请求体读取上限(64 KiB,防滥用) */
const BODY_LIMIT = 64 * 1024

/* Web 可编辑字段白名单与类型约束(不含凭证;语言跟随 dsh web,不提供配置项) */
const PATCH_FIELDS: Record<keyof WebConfigPatch, { type: 'boolean' | 'string' | 'number', values?: readonly string[] }> = {
  enabled: { type: 'boolean' },
  reportInterval: { type: 'number' },
  reportEnabled: { type: 'boolean' },
  includeTokens: { type: 'boolean' },
  includePrompts: { type: 'boolean' },
  debug: { type: 'boolean' },
  tableBorders: { type: 'boolean' },
  digitGrouping: { type: 'string', values: ['thousand', 'myriad'] },
}

/* 挂载 Web UI 路由;返回的清理函数随插件卸载调用 */
export function attachWebUi(ctx: Context, deps: WebUiDeps): void {
  let disposeRoutes: (() => void) | undefined
  /* 凭证代次: 每次凭证变更(保存/清除)递增. 同步响应若跨了代次就不能落盘, 否则旧账号的云端数据会串号 */
  const credentialGate = { generation: 0 }
  const offCredentialChange = deps.auth.onChange(() => { credentialGate.generation += 1 })
  ctx.effect(() => () => { offCredentialChange() })

  const registerRoutes = (): void => {
    const webServer = ctx.get('webServer', false) as WebServerLike | undefined
    if (!webServer) return
    /* 统一兜底:处理器异常(如落盘失败)时回 500,避免请求悬挂与未处理的 Promise 拒绝 */
    const safe = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
      (req: IncomingMessage, res: ServerResponse): void => {
        /* 带自定义请求头或 application/json 的请求都是非简单请求, 浏览器会先发 OPTIONS 预检;
            宿主 webserver 未必自行响应预检, 这里自包含地回 204, 否则预检拿到 405
            会让浏览器阻止实际请求, 全部 POST 路由与手动同步一起失效 */
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { Allow: 'GET, POST, OPTIONS' })
          res.end()
          return
        }
        void handler(req, res).catch((error: unknown) => {
          /* 处理器异常一律留痕: 只回 500 不记日志会让落盘失败与鉴权失败无法排查 */
          const reason = error instanceof Error ? error.message : String(error)
          deps.logger?.warn?.('[wakatime] web request failed: ' + reason)
          if (res.headersSent) {
            if (!res.writableEnded) res.end()
            return
          }
          if (error instanceof PayloadTooLargeError) {
            writeJson(res, 413, { ok: false, error: 'payload too large' })
            return
          }
          writeJson(res, 500, { ok: false, error: 'internal error' })
        })
      }
    /* 注册失败(宿主拒绝重复路径等)时回滚已注册的处理器并留痕:
       直接抛出会把异常送到事件分发链上, 而已注册的路由还留着 */
    const disposers: (() => void)[] = []
    try {
      disposers.push(webServer.register({ kind: 'exact', path: WEB_STATUS_PATH, handler: safe((req, res) => handleStatus(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_CONFIG_PATH, handler: safe((req, res) => handleConfig(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_CREDENTIAL_PATH, handler: safe((req, res) => handleCredential(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_CREDENTIAL_CLEAR_PATH, handler: safe((req, res) => handleCredentialClear(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_LOGS_PATH, handler: safe((req, res) => handleLogs(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_RETRY_PATH, handler: safe((req, res) => handleRetry(req, res, deps)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_SYNC_PATH, handler: safe((req, res) => handleSync(req, res, deps, credentialGate)) }))
      disposers.push(webServer.register({ kind: 'exact', path: WEB_MIGRATE_PATH, handler: safe((req, res) => handleMigrate(req, res, deps)) }))
    } catch (error) {
      for (const dispose of disposers) {
        try { dispose() } catch { /* 回滚失败不能掩盖原始错误 */ }
      }
      const reason = error instanceof Error ? error.message : String(error)
      deps.logger?.warn?.('[wakatime] failed to register web routes: ' + reason)
      return
    }
    disposeRoutes = () => {
      for (const dispose of disposers) {
        /* 与注册回滚同口径: 单个 disposer 抛错不能跳过其余路由的摘除 */
        try { dispose() } catch { /* 已摘除或宿主已销毁 */ }
      }
    }
  }

  registerRoutes()
  /* 服务晚于插件出现时补挂;销毁时先摘除,避免注册陈旧处理器 */
  ctx.on('internal/service', (name) => {
    if (name !== 'webServer') return
    disposeRoutes?.()
    disposeRoutes = undefined
    registerRoutes()
  })
  ctx.effect(() => () => { disposeRoutes?.() })
}

async function handleStatus(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'GET') {
    methodNotAllowed(res)
    return
  }
  /* 状态查询会解析账号名(可能写回配置并外呼): 与同步接口一样要求客户端标识头,
     跨站 img/script 带不了自定义头, 只能停在预检 */
  if (req.headers[SYNC_CLIENT_HEADER] !== '1') {
    writeJson(res, 403, { ok: false, error: 'client header required' })
    return
  }
  /* 其它 profile 进程可能刚写过数据:先按 mtime 并入, 界面立即看到对方增量 */
  await deps.store.reloadIfChanged()
  /* 解析账号名(已缓存时直接返回, 未缓存时最多等一次资料请求): Web 状态要与 wakatime_status 同口径 */
  const status = await deps.auth.getStatus()
  const config = deps.runtimeConfig.get()
  /* 检测到旧版数据时带上来源, 界面据此显示迁移提示 */
  const legacy = deps.store.legacyStatus()
  const slotOf = (slot: typeof status.write): WebSlotStatus => ({
    configured: slot.configured,
    fromEnv: slot.fromEnv,
    fromWakatimeCfg: slot.fromWakatimeCfg,
    ...(slot.maskedSecret === undefined ? {} : { maskedSecret: slot.maskedSecret }),
    ...(slot.updatedAt === undefined ? {} : { updatedAt: slot.updatedAt }),
  })
  const body: WebStatusResponse = {
    configured: status.configured,
    fromEnv: status.fromEnv,
    write: slotOf(status.write),
    read: slotOf(status.read),
    sameAccount: status.sameAccount,
    ...(status.username === undefined ? {} : { username: status.username }),
    ...(status.writeScope === undefined ? {} : { writeScope: status.writeScope }),
    /* 配置文件处于只读运行态(结构版本更高或不可写): 界面据此提示并禁用保存 */
    ...(deps.configManager.isReadOnly() ? { readOnly: true } : {}),
    /* 数据侧只读(结构版本更高/读不出/待迁移): 本进程不写盘, 界面必须提示, 否则退出即丢 */
    /* 待迁移态的只读由迁移入口与红字提示表达, 不重复出只读横幅(两者并存会自相矛盾) */
    ...(deps.store.isWriteBlocked() && deps.store.legacyStatus() === null ? { dataReadOnly: true } : {}),
    config: {
      enabled: config.enabled,
      reportInterval: config.reportInterval,
      reportEnabled: config.reportEnabled,
      includeTokens: config.includeTokens,
      includePrompts: config.includePrompts,
      debug: config.debug,
      tableBorders: config.tableBorders,
      digitGrouping: config.digitGrouping,
    },
    stats: resolveStatsView(deps.store.snapshot()),
    transmission: deps.heartbeat.transmissionStatus(),
    ...(legacy === null ? {} : { legacy }),
  }
  writeJson(res, 200, body)
}

async function handleConfig(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'POST') {
    methodNotAllowed(res)
    return
  }
  if (!guardRequest(req, res)) return
  let payload: unknown
  try {
    payload = JSON.parse(await readBody(req))
  } catch (error) {
    /* 超限是独立的 413, 不能被宽 catch 吞成"JSON 非法" */
    if (error instanceof PayloadTooLargeError) {
      writeJson(res, 413, { ok: false, error: 'payload too large' })
      return
    }
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  const patch = sanitizePatch(payload)
  if (!patch) {
    writeJson(res, 400, { ok: false, error: 'invalid config patch' })
    return
  }
  /* 空补丁直接拒绝: 放过去会推进 settingsUpdatedAt, 文件缺失时还会顺手新建一份 config.json */
  if (Object.keys(patch).length === 0) {
    writeJson(res, 400, { ok: false, error: 'invalid config patch' })
    return
  }
  const invalid = validateConfigPatch(patch)
  if (invalid !== null) {
    writeJson(res, 400, { ok: false, error: 'invalid-value', field: invalid })
    return
  }
  try {
    await deps.runtimeConfig.update(patch)
  } catch (error) {
    if (error instanceof ConfigReadOnlyError) {
      writeJson(res, 409, { ok: false, error: 'config_readonly' })
      return
    }
    /* 落盘失败与凭证路由同口径: 回稳定错误码, 而不是让兜底处理器回 internal error */
    deps.logger?.warn?.('[wakatime] failed to persist config: ' + String(error))
    writeJson(res, 500, { ok: false, error: 'persist_failed' })
    return
  }
  const body: WebConfigResponse = { ok: true }
  writeJson(res, 200, body)
}

/* 保存或更换凭证:服务端验证通过后覆盖保存;更换后本地数据保留 */
async function handleCredential(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'POST') {
    methodNotAllowed(res)
    return
  }
  if (!guardRequest(req, res)) return
  let payload: WebCredentialPayload
  try {
    payload = JSON.parse(await readBody(req)) as WebCredentialPayload
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      writeJson(res, 413, { ok: false, error: 'payload too large' })
      return
    }
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  if (typeof payload !== 'object' || payload === null) {
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  /* 槽位必须显式给出: 写入槽与读取槽接受的凭证类型不同, 不能靠猜 */
  const slot = payload.slot === 'write' || payload.slot === 'read' ? payload.slot : undefined
  if (slot === undefined) {
    writeJson(res, 400, { ok: false, error: 'slot is required' })
    return
  }
  try {
    const secret = typeof payload.secret === 'string' ? payload.secret : ''
    const result = await deps.auth.setCredential(slot, secret)
    const body: WebCredentialResponse = {
      ok: true,
      slot: result.slot,
      maskedSecret: result.maskedSecret,
      credentialUpdatedAt: result.updatedAt,
      username: result.username ?? null,
      existed: result.existed,
      replaced: result.replaced,
      sameAccount: result.sameAccount,
      paired: result.paired,
      ...(result.writeScope === undefined ? {} : { writeScope: result.writeScope }),
    }
    writeJson(res, 200, body)
  } catch (error) {
    /* 格式不合法给稳定错误码(前端按码翻译);其余一律折叠成固定错误码,
       不把落盘失败或内部异常原文回给浏览器 */
    if (error instanceof CredentialInputError) {
      /* 槽位被环境变量占住属于"状态冲突"而不是请求格式错误, 与清除路由统一回 409 */
      const status = error.code === 'env_locked' ? 409 : 400
      writeJson(res, status, { ok: false, error: error.code })
      return
    }
    /* 只读运行与落盘失败必须与"凭证无效"区分开: 前者重填多少次都不会成功 */
    if (error instanceof ConfigReadOnlyError) {
      writeJson(res, 409, { ok: false, error: 'config_readonly' })
      return
    }
    deps.logger?.warn?.('[wakatime] failed to save credential: ' + String(error))
    writeJson(res, 500, { ok: false, error: 'persist_failed' })
  }
}

/* 清除已保存凭证(本地数据保留) */
async function handleCredentialClear(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'POST') {
    methodNotAllowed(res)
    return
  }
  if (!guardRequest(req, res)) return
  /* 请求体可选: 带 slot 只清该槽, 不带(或空体)清两槽 */
  let payload: WebCredentialClearPayload = {}
  try {
    const raw = await readBody(req)
    const parsed = raw.trim() === '' ? {} : JSON.parse(raw) as unknown
    /* 只有对象才是合法请求体: null/数组不能被当成"清两槽"静默接受 */
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      writeJson(res, 400, { ok: false, error: 'invalid json body' })
      return
    }
    payload = parsed as WebCredentialClearPayload
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      writeJson(res, 413, { ok: false, error: 'payload too large' })
      return
    }
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  /* 槽位字段出现但不在枚举内时明确拒绝: 静默按"清两槽"处理会让一次字段拼错
     不可恢复地清掉两份凭证 */
  if (payload.slot !== undefined && payload.slot !== 'write' && payload.slot !== 'read') {
    writeJson(res, 400, { ok: false, error: 'invalid slot' } satisfies WebCredentialClearResponse)
    return
  }
  let skipped: ('write' | 'read')[] = []
  try {
    skipped = await deps.auth.clearCredential(payload.slot === 'write' || payload.slot === 'read' ? payload.slot : undefined)
  } catch (error) {
    /* 目标槽位全被环境变量占住时配置文件里的凭证删了也不起作用, 明确拒绝而不是假装成功 */
    if (error instanceof ConfigReadOnlyError) {
      writeJson(res, 409, { ok: false, error: 'config_readonly' } satisfies WebCredentialClearResponse)
      return
    }
    /* 凭证类失败(如 env_locked)回 409; 落盘失败与内部异常回 500, 与保存/配置路由同口径 */
    if (error instanceof CredentialInputError) {
      writeJson(res, 409, { ok: false, error: error.code } satisfies WebCredentialClearResponse)
      return
    }
    deps.logger?.warn?.('[wakatime] failed to clear credential: ' + String(error))
    writeJson(res, 500, { ok: false, error: 'persist_failed' } satisfies WebCredentialClearResponse)
    return
  }
  const body: WebCredentialClearResponse = { ok: true, ...(skipped.length === 0 ? {} : { skipped }) }
  writeJson(res, 200, body)
}

/* 上报记录:失败任务附带心跳对象与尝试次数,供前端渲染重试入口 */
async function handleLogs(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'GET') {
    methodNotAllowed(res)
    return
  }
  /* 与同步/状态路由同口径: 该路由会按 mtime 重载磁盘视图并可能排落盘, 要求客户端标识头,
     跨站 <img>/<script> 带不了自定义头, 会在预检阶段被拦下 */
  if (req.headers[SYNC_CLIENT_HEADER] !== '1') {
    writeJson(res, 403, { ok: false, error: 'client header required' })
    return
  }
  /* 其它 profile 进程的上报记录也并进来:先按 mtime 同步磁盘, 再与进程内记录按 id 合并 */
  await deps.store.reloadIfChanged()
  const local = deps.heartbeat.pendingState()
  const disk = deps.store.pending()
  const localFailedIds = new Set(local.failed.map((task) => task.id))
  /* 同 id 以本进程内存为准: 本进程刚重试掉的失败任务不该被磁盘视图顶回 failed,
     否则该行会显示为不可重试并卡到下一次落盘 */
  const failed = new Map([...disk.failed, ...local.failed].map((task) => [task.id, task]))
  const merged = new Map<string, ReportEntry>()
  for (const entry of [...disk.report, ...deps.heartbeat.reportLog()]) merged.set(entry.id, entry)
  /* 任务行与批次行各按自己的上限截断后再按时间倒序: 任务行是界面上唯一的重试入口, 不能被批次行挤掉 */
  const entries = trimReportLog([...merged.values()]).sort((a, b) => b.time - a.time)
  const body: WebLogEntry[] = entries.map((entry) => {
    const task = entry.taskId !== undefined ? failed.get(entry.taskId) : undefined
    /* 只有本进程持有的失败任务才可重试, 其它进程的只读展示 */
    const localTask = entry.taskId !== undefined && localFailedIds.has(entry.taskId)
    return {
      id: entry.id,
      time: entry.time,
      kind: entry.kind,
      count: entry.count,
      ok: entry.ok,
      ...(entry.state !== undefined ? { state: entry.state } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      ...(entry.batchId !== undefined ? { batchId: entry.batchId } : {}),
      ...(entry.retryCount !== undefined ? { retryCount: entry.retryCount } : {}),
      ...(entry.errorKind !== undefined ? { errorKind: entry.errorKind } : {}),
      ...(task !== undefined ? { entity: task.heartbeat.entity, attempts: task.attempts } : {}),
      ...(entry.taskId === undefined ? {} : { retryable: localTask }),
    }
  })
  writeJson(res, 200, body)
}

/* 手动重试一条失败任务:移回推送队列并立即尝试一轮 */
async function handleRetry(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'POST') {
    methodNotAllowed(res)
    return
  }
  if (!guardRequest(req, res)) return
  let payload: WebRetryPayload
  try {
    payload = JSON.parse(await readBody(req)) as WebRetryPayload
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      writeJson(res, 413, { ok: false, error: 'payload too large' })
      return
    }
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  if (typeof payload !== 'object' || payload === null) {
    writeJson(res, 400, { ok: false, error: 'invalid json body' })
    return
  }
  if (typeof payload.id !== 'string' || payload.id === '') {
    writeJson(res, 400, { ok: false, error: 'id is required' })
    return
  }
  if (!deps.heartbeat.retryFailedTask(payload.id)) {
    const body: WebRetryResponse = { ok: false, error: 'task not found' }
    writeJson(res, 404, body)
    return
  }
  /* 在途推送先结算, 再发起一轮:避免 push() 因重入保护直接返回造成"假成功";
     两者任一没真正推进都不算已重试, 由前端按 busy 提示而不是显示成功 */
  const idle = await deps.heartbeat.whenIdle()
  if (!idle) {
    /* 本轮推送一直没结算: 任务已移回队尾, 会在下一轮送出 */
    writeJson(res, 503, { ok: false, error: 'push busy' } satisfies WebRetryResponse)
    return
  }
  /* 已空闲却没能发起推送, 说明上报总开关关闭或队列为空: 任务已入队, 不算失败 */
  await deps.heartbeat.push()
  const body: WebRetryResponse = { ok: true }
  writeJson(res, 200, body)
}

/* 云端同步:拉取 summaries AI 聚合写入本地数据,返回解析后的战绩视图;
   请求头带强制刷新标记时跳过缓存;未配置凭证或失败均返回可读原因 */
async function handleSync(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps, credentialGate: { generation: number }): Promise<void> {
  if (req.method !== 'GET') {
    methodNotAllowed(res)
    return
  }
  /* 同步会写云端快照, 属有副作用操作: 带 Origin 时要求同源 */
  if (!guardOrigin(req, res)) return
  /* 仅校验 Origin 挡不住跨站 <img>/<script>(它们不带 Origin): 再要求客户端标识头,
     跨站要带自定义头必须先过预检, 而本路由不响应预检, 浏览器会直接拦下 */
  if (req.headers[SYNC_CLIENT_HEADER] !== '1') {
    writeJson(res, 403, { ok: false, error: 'client header required' })
    return
  }
  await deps.store.reloadIfChanged()
  const force = isForceRequest(req)
  const generation = credentialGate.generation
  const data = await deps.sync.sync({ force })
  /* 等待期间凭证被保存/清除: 这份结果属于旧凭证, 不能写进本地云端快照.
     与客户端约定的稳定错误码为 credential changed(HTTP 200) */
  if (generation !== credentialGate.generation) {
    writeJson(res, 200, { ok: false, error: 'credential changed' } satisfies WebSyncResponse)
    return
  }
  if (data !== null) {
    deps.store.setCloud(data)
    const body: WebSyncResponse = { ok: true, data: resolveStatsView(deps.store.snapshot()) }
    writeJson(res, 200, body)
    return
  }
  const status = await deps.auth.getStatus({ resolveAccount: false })
  /* 三种失败要能区分: 读取槽未配置 / 读取槽被服务端拒绝 / 网络或上游失败.
     只按 status.read.configured 二分会把"令牌失效"误报成网络问题 */
  const failure = deps.sync.lastFailure()
  const error = failure === 'unconfigured' || (failure === undefined && !status.read.configured)
    ? 'credential not configured'
    : failure === 'rejected' ? 'credential rejected' : 'sync failed (network or upstream error)'
  writeJson(res, 200, { ok: false, error } satisfies WebSyncResponse)
}

/* 迁移检测到的旧版数据: 由界面上的红字提示触发; 成功后返回迁移后的战绩视图 */
async function handleMigrate(req: IncomingMessage, res: ServerResponse, deps: WebUiDeps): Promise<void> {
  if (req.method !== 'POST') {
    methodNotAllowed(res)
    return
  }
  if (!guardRequest(req, res)) return
  const migrated = await deps.migrate()
  if (!migrated) {
    /* 幂等: 另一个进程已经迁移过时无事可做, 不算失败 */
    if (deps.store.legacyStatus() === null) {
      writeJson(res, 200, { ok: true, data: resolveStatsView(deps.store.snapshot()) } satisfies WebMigrateResponse)
      return
    }
    writeJson(res, 500, { ok: false, error: 'migration failed' } satisfies WebMigrateResponse)
    return
  }
  const body: WebMigrateResponse = { ok: true, data: resolveStatsView(deps.store.snapshot()) }
  writeJson(res, 200, body)
}

/* 写操作来源校验: 要求 application/json(浏览器的跨站简单请求带不了该类型),
   并对自带 Origin 的请求校验同源, 防止任意网页清凭证或改开关 */
function guardOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  /* 同源 GET 通常不带 Origin, 带了才校验 */
  if (typeof origin !== 'string' || origin === '' || typeof host !== 'string') return true
  if (isSameOrigin(origin, host)) return true
  writeJson(res, 403, { ok: false, error: 'origin not allowed' })
  return false
}

/* 同源判定: Host 与 Origin 都按小写比较, 且把 localhost / 127.0.0.1 / [::1] 视为同一类本机来源
   (反向代理可能改写 Host, 直连与回环名混用也不应被拒) */
function isSameOrigin(origin: string, host: string): boolean {
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
  try {
    const parsed = new URL(origin)
    const originHost = parsed.host.toLowerCase()
    const requestHost = host.toLowerCase()
    if (originHost === requestHost) return true
    const originName = parsed.hostname.toLowerCase()
    const requestName = requestHost.startsWith('[')
      ? requestHost.slice(0, requestHost.indexOf(']') + 1)
      : requestHost.split(':')[0]
    return loopback.has(originName) && loopback.has(requestName)
  } catch {
    return false
  }
}

function guardRequest(req: IncomingMessage, res: ServerResponse): boolean {
  if (!guardOrigin(req, res)) return false
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    writeJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return false
  }
  return true
}

/* 手动同步:请求头携带强制刷新标记时跳过缓存。
   不用查询参数的原因: 带查询参数的 GET 会被浏览器当作跨源请求(不带 Origin),
   小后端无法据此判定来源, 只能一律拒绝 */
function isForceRequest(req: IncomingMessage): boolean {
  const flag = req.headers[SYNC_FORCE_HEADER]
  if (Array.isArray(flag)) return flag.some((item) => item === '1')
  return flag === '1'
}

/* 白名单校验:未知字段忽略,已知字段类型不符(或枚举越界)整体拒绝 */
function sanitizePatch(value: unknown): WebConfigPatch | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const patch: WebConfigPatch = {}
  for (const [key, spec] of Object.entries(PATCH_FIELDS) as [keyof WebConfigPatch, { type: 'boolean' | 'string' | 'number', values?: readonly string[] }][]) {
    const raw = (value as Record<string, unknown>)[key]
    if (raw === undefined) continue
    if (spec.type === 'boolean' && typeof raw !== 'boolean') return undefined
    if (spec.type === 'string' && typeof raw !== 'string') return undefined
    if (spec.type === 'number' && (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0)) return undefined
    if (spec.values !== undefined && !spec.values.includes(String(raw))) return undefined
    patch[key] = raw as never
  }
  return patch
}

/* 请求体超限: 由 safe() 映射为 413, 与其它错误区分开 */
class PayloadTooLargeError extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    let settled = false
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      finish()
    }
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      data += chunk.toString('utf8')
      /* 按字节判定: 按字符串长度计会让多字节请求体实际允许到数倍上限 */
      if (bytes > BODY_LIMIT) {
        /* 超限后停止收集但继续把剩余数据读掉丢弃: 直接 destroy 会让 413 响应写不回去,
           客户端只能看到 ECONNRESET; 边读边丢则响应能正常送达, 连接也不会悬挂 */
        req.removeAllListeners('data')
        req.resume()
        settle(() => reject(new PayloadTooLargeError('request body too large')))
      }
    })
    req.on('end', () => settle(() => resolve(data)))
    req.on('error', (error) => settle(() => reject(error)))
    /* 客户端中途断开时不会再触发 end: 不监听 close 会让 handler 永远挂着 */
    req.on('close', () => settle(() => reject(new Error('request closed'))))
  })
}

/* 方法不允许: 与其它失败一样回 JSON 体, 避免前端与脚本拿到空响应 */
function methodNotAllowed(res: ServerResponse): void {
  writeJson(res, 405, { ok: false, error: 'method not allowed' })
}

function writeJson(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
  })
  res.end(JSON.stringify(body))
}
