/*
 * 认证管理模块实现
 * 作者: JularDepick
 *
 * 0.5.0 起凭证分两槽: 写入槽(API Key)负责心跳上报, 读取槽(个人 OAuth 令牌)负责账号资料与
 * 云端战绩. 官方把 API Key 限定为写入专用、个人令牌限定为读取专用, 单凭证无法同时满足
 * 「能写」与「能读」, 故两槽并存; 两槽缺一即视为未配置(上报暂停但队列保留),
 * 且两槽必须指向同一个 WakaTime 用户(保存时取证, 见 same-account.ts).
 * 明文只存在于 host 进程与配置文件(0600), 任何读取面只下发打码值.
 */

import {
  ANONYMOUS_DISPLAY_NAME,
  CLOUD_SUMMARY_RANGE,
  CONFIG_FILE_VERSION,
  ENV_API_KEY,
  ENV_OAUTH_TOKEN,
  HEARTBEATS_PATH,
  SUMMARIES_PATH,
  USER_INFO_PATH,
  USER_PROFILE_FAILURE_TTL_MS,
  USER_PROFILE_STATUS_TIMEOUT_MS,
} from '../constants'
import type { ConfigManager, StoredConfig, StoredCredentialSlot } from '../config-manager'
import type { CredentialRejectReason, CredentialSlot } from '../credential-format'
import { detectSlotCredential, maskCredential } from '../credential-format'
import type { CredentialErrorCode } from '../errors'
import { ConfigReadOnlyError, CredentialInputError, NotAuthenticatedError } from '../errors'
import type { AuthHeader, HttpClient } from '../http'
import { WakaTimeError } from '../http'
import { ApiKeyCredential, OauthCredential } from './credential'
import { probeSameAccount } from './same-account'
import type { AuthManager, AuthStatus, SameAccountVerdict, SetCredentialResult, SlotStatus, UserProfile } from './types'
import { readWakatimeCfgApiKey } from './wakatime-cfg'

/* 单槽凭证解析结果: source 标明来源, 只有两槽都来自落盘配置时同账号结论才有效 */
interface ResolvedSlot {
  secret: string | null
  source: 'env' | 'stored' | 'wakatime_cfg' | null
}

/* /users/current 响应中用于解析账号名的字段(官方 username 与 full_name 均可为 null) */
export interface ProfileFields {
  id?: string
  username?: string | null
  display_name?: string | null
  full_name?: string | null
  email?: string | null
}

/* 日志出口(取证清理与账号解析留痕) */
export interface AuthLogger {
  warn?: (message: string) => void
}

/* 是否为匿名占位显示名(服务端在未设置用户名与姓名时返回的固定值) */
function isAnonymousPlaceholder(value: string): boolean {
  return value.toLowerCase() === ANONYMOUS_DISPLAY_NAME.toLowerCase()
}

/* 解析展示用账号名:依次取 username、full_name、display_name、email、id,
   跳过空值与匿名占位;全部不可用时返回 undefined(界面只显示已配置状态) */
export function pickUsername(user: ProfileFields): string | undefined {
  const candidates = [user.username, user.full_name, user.display_name, user.email, user.id]
  for (const candidate of candidates) {
    const value = typeof candidate === 'string' ? candidate.trim() : ''
    if (!value || isAnonymousPlaceholder(value)) continue
    return value
  }
  return undefined
}

/* 给异步操作加超时:超时按失败处理,避免状态查询被网络请求拖住;
   超时时经信号一并中止底层请求, 不让已无用的请求继续占用连接 */
function withTimeout<T>(task: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, ms)
  timer.unref?.()
  return task(controller.signal).finally(() => { clearTimeout(timer) })
}

/* 首次落盘的配置骨架: settings 留空.
   若在这里写入默认值, 用户仅仅保存一次凭证就会把上报相关配置项钉死,
   之后修改 cordis.yml 的同名项静默失效 */
function emptyConfig(): StoredConfig {
  return { version: CONFIG_FILE_VERSION, settings: {} }
}

/* 识别失败原因 -> 稳定错误码(界面按码翻译): unknown 在旧口径里叫 unknown_format, 其余同名 */
function rejectCode(reason: CredentialRejectReason): CredentialErrorCode {
  return reason === 'unknown' ? 'unknown_format' : reason
}

/* 两份配置里的读取槽凭证是否仍是同一份(secret 与写入时刻都相同) */
function sameReadCredential(a: StoredConfig | null, b: StoredConfig | null): boolean {
  const left = a?.readCredential
  const right = b?.readCredential
  if (left === undefined || right === undefined) return left === right
  return left.secret === right.secret && left.updatedAt === right.updatedAt
    && (a?.readCredentialUpdatedAt ?? 0) === (b?.readCredentialUpdatedAt ?? 0)
}

export class AuthManagerImpl implements AuthManager {
  /* 配置内存缓存(含凭证);任何写入后同步更新 */
  private stored: StoredConfig | null = null
  /* 账号名解析失败时刻:窗口内不再外呼资料接口 */
  private profileFailureAt = 0
  /* 环境变量读取槽解析出的账号名(内存缓存, 不落盘; 令牌变化时按 secret 失效) */
  private envProfile: { secret: string; username: string } | undefined
  /* 已告警过的环境变量槽位(避免每轮状态查询都重复告警) */
  private readonly envWarned = new Set<CredentialSlot>()
  /* 官方配置文件里的 API Key 形态告警只记一次 */
  private cfgWarned = false
  private loaded = false
  /* 凭证变更订阅者(作废云端快照等副作用由调用方处理) */
  private readonly listeners = new Set<() => void>()
  /* 凭证写入串行化: 保存与清除都要联网取证, 并发时各写一条探测心跳且落盘结论可能互相作废,
     故与配置管理器同样的思路, 本进程内一次只跑一个写操作 */
  private writes: Promise<unknown> = Promise.resolve()
  private readonly logger?: AuthLogger

  constructor(
    private readonly http: HttpClient,
    private readonly configManager: ConfigManager,
    logger?: AuthLogger,
  ) {
    this.logger = logger
  }

  /* 订阅凭证变更(保存/清除后触发);返回取消订阅函数 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /* 写入槽凭证原文;未配置时返回 null */
  async getWriteSecret(): Promise<string | null> {
    return this.slotSecret('write')
  }

  /* 读取槽凭证原文;未配置时返回 null */
  async getReadSecret(): Promise<string | null> {
    return this.slotSecret('read')
  }

  /* 写入槽认证头;两槽缺一、两槽不同账号时抛 NotAuthenticatedError.
     上报按「配置完整才推送」的口径: 只配好写入槽就推, 登录面会看起来正常却缺少账号与战绩,
     两个状态来回跳, 故要求两槽齐备才推送(心跳留在队列, 补齐后自动续传) */
  async getWriteAuthHeader(): Promise<AuthHeader> {
    const write = await this.resolveSlot('write')
    if (write.secret === null) throw new NotAuthenticatedError()
    const read = await this.resolveSlot('read')
    if (read.secret === null) throw new NotAuthenticatedError()
    /* 两槽已确认不是同一个账号时拒绝写入: 否则心跳会进错账号的报表.
       任一槽来自环境变量或官方配置文件时, 落盘结论对不上当前生效的凭证(状态接口此时也报 unknown), 故不据此拦停 */
    if (this.verdictApplicable(write, read) && this.sameAccountOf(this.stored) === 'different') throw new NotAuthenticatedError()
    return new ApiKeyCredential(write.secret).authHeader()
  }

  /* 读取槽认证头;未配置时抛 NotAuthenticatedError.
     与写入槽同口径: 任一槽来自环境变量或官方配置文件时, 落盘的取证结论对不上当前生效的凭证, 故不据此拦停 */
  async getReadAuthHeader(): Promise<AuthHeader> {
    const read = await this.resolveSlot('read')
    if (read.secret === null) throw new NotAuthenticatedError()
    const write = await this.resolveSlot('write')
    if (this.verdictApplicable(write, read) && this.sameAccountOf(this.stored) === 'different') throw new NotAuthenticatedError()
    return new OauthCredential(read.secret).authHeader()
  }

  /* 保存单槽凭证:格式校验 -> 服务端验证 -> 同账号取证 -> 覆盖落盘;验证失败不落盘.
     该槽由环境变量提供时保存不会生效, 直接拒绝并提示移除环境变量 */
  setCredential(slot: CredentialSlot, input: string): Promise<SetCredentialResult> {
    return this.queueWrite(() => this.applyCredential(slot, input))
  }

  /* 串行执行一次写操作: 前一个失败不影响后一个 */
  private queueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writes.then(task, task)
    this.writes = run.catch(() => {})
    return run
  }

  /* 实际保存流程(在写队列内执行) */
  private async applyCredential(slot: CredentialSlot, input: string): Promise<SetCredentialResult> {
    if (this.envSecret(slot) !== null) throw new CredentialInputError('env_locked')
    /* 只读运行态直接拒绝: 否则会先做一次写入探测(单次最长 30 秒)才在落盘阶段失败,
       用户白等一个往返; 与清除凭证的前置闸门同口径.
       config() 每次都会按 mtime 刷新磁盘状态: 只读可能只是本进程的过期判断,
       磁盘已回到可识别结构时会在这里复位, 不会切断进程内的自愈路径 */
    const current = await this.config()
    if (this.configManager.isReadOnly()) throw new ConfigReadOnlyError()
    const detection = detectSlotCredential(input, slot)
    if (!detection.ok) throw new CredentialInputError(rejectCode(detection.reason))
    const secret = input.trim()
    const stored = current ?? emptyConfig()

    /* 逐槽验证: 读取槽有读取面可校验身份, 写入槽只能靠一次空载荷写入探测 */
    let profile: UserProfile = {}
    let writeScope: 'ok' | 'missing' | 'unknown' | undefined
    if (slot === 'write') {
      writeScope = await this.probeWriteScope(secret)
      if (writeScope === 'missing') throw new CredentialInputError('write_scope')
      if (writeScope !== 'ok') throw new CredentialInputError('network')
    } else {
      try {
        profile = await this.validateReadSecret(secret)
      } catch (error) {
        /* 读取槽与写入槽同等对待: 401/403 是凭证被拒, 其余上游异常(含 429 限流、
           其它 4xx 与 200 非 JSON 响应)统一归为验证失败可重试, 不让 WakaTimeError 逃到
           Web 500 persist_failed 或工具"未预期错误" */
        if (error instanceof WakaTimeError) {
          if (error.status === 401 || error.status === 403) throw new CredentialInputError('read_scope')
          throw new CredentialInputError('network')
        }
        throw error
      }
    }

    /* 另一次取证的槽位凭证: 已存配置或环境变量 */
    const writeSecret = slot === 'write' ? secret : await this.slotSecret('write')
    const readSecret = slot === 'read' ? secret : await this.slotSecret('read')
    const verdict = await this.checkSameAccount(writeSecret, readSecret)
    /* 两槽不属于同一个用户: 拒绝保存, 让用户改填同一个账号的凭证 */
    if (verdict === 'different') {
      this.logger?.warn?.('[wakatime] rejected credential: the two slots belong to different accounts')
      throw new CredentialInputError('different_account')
    }

    /* 落盘时刻在取证之后再取: 取证要联网, 这段时间里其它进程可能刚改过同一槽,
       用取证前的时刻会让本次写入在合并时被当成"较旧"而静默丢弃 */
    const stamp = Date.now()
    const previous = this.storedSlot(stored, slot)
    const existed = previous?.secret === secret
    const replaced = previous !== undefined && !existed
    const record: StoredCredentialSlot = {
      secret,
      type: slot === 'write' ? 'api_key' : 'oauth',
      updatedAt: stamp,
    }
    /* 换读取槽凭证时账号缓存必须整体替换: 解析不到新账号名就清空, 否则会一直显示上一个账号 */
    const { userId: _oldUserId, username: _oldUsername, accountUpdatedAt: _oldAccountAt, ...rest } = stored
    const writeUpdatedAt = slot === 'write' ? stamp : (stored.writeCredentialUpdatedAt ?? 0)
    const readUpdatedAt = slot === 'read' ? stamp : (stored.readCredentialUpdatedAt ?? 0)
    const next: StoredConfig = {
      ...rest,
      version: CONFIG_FILE_VERSION,
      ...(slot === 'write'
        ? { writeCredential: record, writeCredentialUpdatedAt: stamp, writeScope }
        : { readCredential: record, readCredentialUpdatedAt: stamp }),
      /* 账号资料只由读取槽的验证结果推进 */
      ...(slot === 'read'
        ? {
            ...(profile.userId === undefined ? {} : { userId: profile.userId }),
            ...(profile.username === undefined ? {} : { username: profile.username }),
            accountUpdatedAt: stamp,
          }
        : {
            ...(stored.userId === undefined ? {} : { userId: stored.userId }),
            ...(stored.username === undefined ? {} : { username: stored.username }),
            ...(stored.accountUpdatedAt === undefined ? {} : { accountUpdatedAt: stored.accountUpdatedAt }),
          }),
      sameAccount: { verdict, writeUpdatedAt, readUpdatedAt, checkedAt: stamp },
    }
    await this.setStored(next)
    const otherSlot: CredentialSlot = slot === 'write' ? 'read' : 'write'
    return {
      slot,
      maskedSecret: maskCredential(secret),
      ...(profile.username === undefined ? {} : { username: profile.username }),
      existed,
      replaced,
      updatedAt: stamp,
      ...(writeScope === undefined ? {} : { writeScope }),
      sameAccount: verdict,
      paired: (await this.slotSecret(otherSlot)) !== null,
    }
  }

  /* 探测写入权限(同时是 API Key 唯一的有效性验证): 发一条故意不合法的写入,
     服务端先校验凭证与 scope 再校验载荷, 缺权限回 401/403(不写入任何数据),
     有权限回 400/422; 网络异常返回 unknown 且不被当成可用 */
  private async probeWriteScope(secret: string): Promise<'ok' | 'missing' | 'unknown'> {
    try {
      await this.http.request(HEARTBEATS_PATH, {
        method: 'POST',
        body: {},
        auth: new ApiKeyCredential(secret).authHeader(),
        noRetry: true,
        maxRetries: 0,
      })
      return 'ok'
    } catch (error) {
      if (error instanceof WakaTimeError) {
        if (error.status === 401 || error.status === 403) return 'missing'
        if (error.status === 400 || error.status === 422) return 'ok'
      }
      return 'unknown'
    }
  }

  /* 两槽同账号取证: 任一槽缺失时无法确认 */
  private async checkSameAccount(writeSecret: string | null, readSecret: string | null): Promise<SameAccountVerdict> {
    if (writeSecret === null || readSecret === null) return 'unknown'
    return probeSameAccount(
      this.http,
      new ApiKeyCredential(writeSecret).authHeader(),
      new OauthCredential(readSecret).authHeader(),
      this.logger,
    )
  }

  /* 清除凭证: 缺省清两槽(本地数据保留); 只清读取槽时账号缓存一并丢弃.
     由环境变量提供的槽位清不掉(配置改不动), 这些槽位不阻断另一槽的清除,
     直接跳过并作为返回值交给调用方提示; 两槽都被环境变量占用时才算失败 */
  clearCredential(slot?: CredentialSlot): Promise<CredentialSlot[]> {
    return this.queueWrite(() => this.applyClearCredential(slot))
  }

  /* 实际清除流程(在写队列内执行) */
  private async applyClearCredential(slot?: CredentialSlot): Promise<CredentialSlot[]> {
    const targets: CredentialSlot[] = slot === undefined ? ['write', 'read'] : [slot]
    const locked = targets.filter((target) => this.envSecret(target) !== null)
    if (locked.length === targets.length) throw new CredentialInputError('env_locked')
    /* 只读态同样拦下清除: 凭证与配置两条写路由都回 409, 清除不能悄悄回 200
       让脚本调用方以为已经清掉了(实际磁盘一点没动). config() 会按 mtime 刷新磁盘状态,
       只读判断过期或磁盘已恢复时在这里自愈, 不能拿旧缓存当成"无凭证可清" */
    const stored = await this.config()
    if (this.configManager.isReadOnly()) throw new ConfigReadOnlyError()
    if (!stored) {
      /* 配置存在但读不出(权限/占用): 磁盘凭证还在, 不能回 200, 交给上层按落盘失败处理 */
      if (this.configManager.isUnreadable()) throw new Error('config file is not readable')
      return locked
    }
    const clearWrite = targets.includes('write') && !locked.includes('write')
    const clearRead = targets.includes('read') && !locked.includes('read')
    /* 只有待清的槽位本来都是空时才无事可做: 否则即使目标槽为空也要推进该槽的变更时刻,
       让其它进程与本进程看到"这次清除"已经发生(并把云端快照作废一次) */
    const writeEmpty = stored.writeCredential === undefined
    const readEmpty = stored.readCredential === undefined
    if ((!clearWrite || writeEmpty) && (!clearRead || readEmpty)) return locked
    const now = Date.now()
    const { writeCredential: _write, writeScope: _scope, readCredential: _read, userId: _userId, username: _username, accountUpdatedAt: _accountAt, sameAccount: _same, ...rest } = stored
    await this.setStored({
      ...rest,
      version: CONFIG_FILE_VERSION,
      ...(clearWrite
        ? { writeCredentialUpdatedAt: now }
        : {
            ...(stored.writeCredential === undefined ? {} : { writeCredential: stored.writeCredential }),
            writeCredentialUpdatedAt: stored.writeCredentialUpdatedAt ?? 0,
            ...(stored.writeScope === undefined ? {} : { writeScope: stored.writeScope }),
          }),
      ...(clearRead
        ? { readCredentialUpdatedAt: now, accountUpdatedAt: now }
        : {
            ...(stored.readCredential === undefined ? {} : { readCredential: stored.readCredential }),
            readCredentialUpdatedAt: stored.readCredentialUpdatedAt ?? 0,
            ...(stored.userId === undefined ? {} : { userId: stored.userId }),
            ...(stored.username === undefined ? {} : { username: stored.username }),
            ...(stored.accountUpdatedAt === undefined ? {} : { accountUpdatedAt: stored.accountUpdatedAt }),
          }),
    })
    return locked
  }

  async getStatus(options: { resolveAccount?: boolean } = {}): Promise<AuthStatus> {
    /* 每次先按 mtime 同步磁盘: 只读/删除/恢复都要立即反映在状态面 */
    await this.config()
    const writeResolved = await this.resolveSlot('write')
    const readResolved = await this.resolveSlot('read')
    const stored = this.stored
    const write = this.slotStatus('write', stored, writeResolved)
    const read = this.slotStatus('read', stored, readResolved)
    const configured = writeResolved.secret !== null && readResolved.secret !== null
    /* 环境变量或官方配置文件提供的槽位没有落盘时间戳, 取证结论无法对齐, 一律按未知处理 */
    const volatile = writeResolved.source === 'env' || writeResolved.source === 'wakatime_cfg'
      || readResolved.source === 'env'
    const sameAccount: SameAccountVerdict = volatile ? 'unknown' : this.sameAccountOf(stored)
    const base: AuthStatus = {
      configured,
      fromEnv: write.fromEnv || read.fromEnv,
      write,
      read,
      sameAccount,
      ...(stored?.writeScope === undefined || writeResolved.source !== 'stored' ? {} : { writeScope: stored.writeScope }),
    }
    if (readResolved.secret === null) return base
    /* 只读面(如 wakatime_config 的 get)不做联网解析, 但已缓存的账号名仍要下发,
       否则 Web 状态与 wakatime_status 会看不到已登录的账号 */
    if (options.resolveAccount === false) {
      const cached = this.cachedUsername(stored, readResolved)
      return cached === undefined ? base : { ...base, username: cached }
    }
    const username = await this.resolveUsername(stored, readResolved)
    return username === undefined ? base : { ...base, username }
  }

  /* 单槽状态(不含明文) */
  private slotStatus(slot: CredentialSlot, stored: StoredConfig | null, resolved: ResolvedSlot): SlotStatus {
    const fromEnv = resolved.source === 'env'
    const fromWakatimeCfg = resolved.source === 'wakatime_cfg'
    if (resolved.secret === null) return { configured: false, fromEnv, fromWakatimeCfg }
    const record = this.storedSlot(stored, slot)
    return {
      configured: true,
      fromEnv,
      fromWakatimeCfg,
      maskedSecret: maskCredential(resolved.secret),
      /* 环境变量与官方配置文件优先于文件凭证: 此时磁盘上的写入时刻属于被覆盖的那一份, 不下发免得误读 */
      ...(resolved.source !== 'stored' || record === undefined ? {} : { updatedAt: record.updatedAt }),
    }
  }

  /* 读取槽凭证校验:
       - 先试账号资料接口(官方标注需 email scope):成功即有效, 并带回账号名;
       - 被 401/403 拒绝时退战绩接口(需 read_summaries)确认, 战绩可用即视为有效;
       - 网络异常一律拒绝, 避免把拼写错误当成可用凭证 */
  private async validateReadSecret(secret: string): Promise<UserProfile> {
    const header = new OauthCredential(secret).authHeader()
    try {
      return await this.fetchUserProfile(header)
    } catch (error) {
      if (!(error instanceof WakaTimeError) || (error.status !== 401 && error.status !== 403)) throw error
      /* 凭证校验是交互式路径, 只重试一次:失败要尽快把结论交回调用方, 不做长退避 */
      await this.http.request(`${SUMMARIES_PATH}?range=${CLOUD_SUMMARY_RANGE}`, {
        method: 'GET',
        auth: header,
        maxRetries: 1,
      })
      return {}
    }
  }

  /* 用认证头拉取账号资料并验证有效性:HTTP 非 2xx(如 401)或网络异常
     视为凭证无效,抛出 WakaTimeError;成功时账号名经 pickUsername 解析 */
  async fetchUserProfile(header: AuthHeader, signal?: AbortSignal): Promise<UserProfile> {
    const data = await this.http.request<{ data?: ProfileFields }>(
      USER_INFO_PATH,
      { method: 'GET', auth: header, maxRetries: 1, signal },
    )
    /* 校验必须看到身份字段: 网关返回 HTML 或重定向页时 HTTP 仍是 2xx,
       不能把这种响应当成"凭证有效" */
    const user = data?.data
    if (typeof user !== 'object' || user === null) {
      throw new WakaTimeError(0, 'unexpected profile response')
    }
    const id = typeof user.id === 'string' ? user.id.trim() : ''
    const hasUsername = typeof user.username === 'string' && user.username.trim() !== ''
    const hasName = typeof user.full_name === 'string' && user.full_name.trim() !== ''
    if (id === '' && !hasUsername && !hasName) {
      throw new WakaTimeError(0, 'unexpected profile response')
    }
    return { userId: user.id, username: pickUsername(user) }
  }

  /* 某一槽凭证原文(含官方配置文件回退) */
  private async slotSecret(slot: CredentialSlot): Promise<string | null> {
    return (await this.resolveSlot(slot)).secret
  }

  /* 解析某一槽的生效凭证与来源: 环境变量 > 插件落盘配置 > 官方 ~/.wakatime.cfg(仅写入槽) */
  private async resolveSlot(slot: CredentialSlot): Promise<ResolvedSlot> {
    const fromEnv = this.envSecret(slot)
    if (fromEnv !== null) return { secret: fromEnv, source: 'env' }
    const stored = await this.config()
    const storedSecret = this.storedSlot(stored, slot)?.secret ?? null
    if (storedSecret !== null) return { secret: storedSecret, source: 'stored' }
    if (slot === 'write') {
      const fromCfg = await this.officialCfgSecret()
      if (fromCfg !== null) return { secret: fromCfg, source: 'wakatime_cfg' }
    }
    return { secret: null, source: null }
  }

  /* 两槽都来自落盘配置时, 落盘的同账号结论才对应生效凭证 */
  private verdictApplicable(write: ResolvedSlot, read: ResolvedSlot): boolean {
    return write.source === 'stored' && read.source === 'stored'
  }

  /* 官方配置文件中的写入槽 API Key 回退: 形态不符时只告警一次, 与环境变量口径一致 */
  private async officialCfgSecret(): Promise<string | null> {
    const secret = await readWakatimeCfgApiKey()
    if (secret === null) return null
    if (!this.cfgWarned && !detectSlotCredential(secret, 'write').ok) {
      this.cfgWarned = true
      this.logger?.warn?.('[wakatime] api_key in ~/.wakatime.cfg does not look like a valid WakaTime API key, the slot may never work')
    }
    return secret
  }

  /* 从落盘配置里取某个槽的凭证记录 */
  private storedSlot(stored: StoredConfig | null, slot: CredentialSlot): StoredCredentialSlot | undefined {
    return slot === 'write' ? stored?.writeCredential : stored?.readCredential
  }

  /* 已落盘的取证结论是否仍然对应当前的两槽: 任一槽变更后结论失效 */
  private sameAccountOf(stored: StoredConfig | null): SameAccountVerdict {
    const record = stored?.sameAccount
    if (record === undefined) return 'unknown'
    if (record.writeUpdatedAt !== (stored?.writeCredentialUpdatedAt ?? 0)) return 'unknown'
    if (record.readUpdatedAt !== (stored?.readCredentialUpdatedAt ?? 0)) return 'unknown'
    return record.verdict
  }

  /* 读取并缓存配置;首次读取时由 config-manager 完成旧结构迁移 */
  private async config(): Promise<StoredConfig | null> {
    if (!this.loaded) {
      this.stored = await this.configManager.load()
      this.loaded = true
      return this.stored
    }
    /* 读取认证头与状态查询前强制核对磁盘结构版本: 即使外部替换保持了 mtime 与大小,
       也能在当次读到未来结构时立即进入只读, 不交出旧凭证缓存 */
    const refreshed = await this.configManager.refreshState(true)
    if (refreshed.changed) this.stored = refreshed.config
    return this.stored
  }

  /* 写入配置并通知订阅者 */
  private async setStored(next: StoredConfig): Promise<void> {
    this.stored = await this.configManager.save(next)
    this.loaded = true
    for (const listener of [...this.listeners]) listener()
  }

  /* 静默写入(仅刷新账号名缓存时不触发凭证变更副作用) */
  private async saveQuietly(next: StoredConfig): Promise<void> {
    this.stored = await this.configManager.save(next)
    this.loaded = true
  }

  /* 环境变量注入的凭证(不落盘): 写入槽用 WAKATIME_API_KEY, 读取槽用 WAKATIME_OAUTH_TOKEN.
     环境变量绕过保存链路(不做格式校验与同账号取证), 因此这里补一次形态检查并只告警一次:
     配错时不至于一直以"已配置"状态静默失败 */
  private envSecret(slot: CredentialSlot): string | null {
    const name = slot === 'write' ? ENV_API_KEY : ENV_OAUTH_TOKEN
    const token = process.env[name]?.trim()
    if (!token) return null
    if (!this.envWarned.has(slot) && !detectSlotCredential(token, slot).ok) {
      this.envWarned.add(slot)
      this.logger?.warn?.(`[wakatime] ${name} does not look like a valid ${slot === 'write' ? 'WakaTime API key' : 'OAuth access token'}, the slot may never work`)
    }
    return token
  }

  /* 已缓存的展示用账号名: 只对来自落盘配置的读取槽有效(环境变量令牌不属于这份缓存) */
  private cachedUsername(stored: StoredConfig | null, readResolved: ResolvedSlot): string | undefined {
    if (readResolved.source !== 'stored') return undefined
    const cached = typeof stored?.username === 'string' ? stored.username.trim() : ''
    return cached && !isAnonymousPlaceholder(cached) ? cached : undefined
  }

  /* 展示用账号名:缓存值可用时直接返回;缺失或仍是匿名占位时用读取槽重新解析并回写,
     解析失败返回 undefined(不展示匿名占位,也不阻塞状态查询) */
  private async resolveUsername(stored: StoredConfig | null, readResolved: ResolvedSlot): Promise<string | undefined> {
    const cached = this.cachedUsername(stored, readResolved)
    if (cached !== undefined) return cached
    const secret = readResolved.secret
    if (secret === null) return undefined
    /* 环境变量提供的读取槽不落盘(没有可回写的配置), 但账号名仍要能解析; 同令牌的结果在内存里记住 */
    if (readResolved.source === 'env') {
      /* 环境变量读取槽轮换时旧缓存/旧冷却必须失效, 否则会长期显示上一个账号名 */
      if (this.envProfile !== undefined && this.envProfile.secret !== secret) {
        this.envProfile = undefined
        this.profileFailureAt = 0
      }
      if (this.envProfile?.secret === secret) return this.envProfile.username
    }
    if (this.envProfile === undefined && this.profileFailureAt > 0 && Date.now() - this.profileFailureAt < USER_PROFILE_FAILURE_TTL_MS) return undefined
    try {
      const profile = await withTimeout(
        (signal) => this.fetchUserProfile(new OauthCredential(secret).authHeader(), signal),
        USER_PROFILE_STATUS_TIMEOUT_MS,
      )
      /* 成功但拿不到可用用户名(仍是匿名占位): 也记一次冷却, 否则每次状态查询都会外呼 */
      this.profileFailureAt = profile.username === undefined ? Date.now() : 0
      if (profile.username === undefined) return undefined
      if (readResolved.source === 'env') {
        this.envProfile = { secret, username: profile.username }
        return profile.username
      }
      /* 回写前重读磁盘: 解析期间读取槽可能被换掉或清除(本进程或其它 profile 进程),
         只有读取槽仍是解析时那一份才写缓存, 否则旧账号名会覆盖新账号的缓存 */
      const latest = await this.config()
      if (latest === null || !sameReadCredential(latest, stored)) return undefined
      const latestName = typeof latest.username === 'string' ? latest.username.trim() : ''
      if (profile.username !== latestName) {
        await this.saveQuietly({
          ...latest,
          ...(profile.userId === undefined ? {} : { userId: profile.userId }),
          username: profile.username,
          accountUpdatedAt: Date.now(),
        })
      }
      return profile.username
    } catch {
      this.envProfile = undefined
      this.profileFailureAt = Date.now()
      return undefined
    }
  }
}

export type { AuthManager, AuthStatus, SameAccountVerdict, SetCredentialResult, SlotStatus, UserProfile } from './types'
