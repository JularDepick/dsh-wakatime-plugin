/*
 * 运行时可变配置
 * 作者: JularDepick
 *
 * Web 设置页经 /api/wakatime/config 写入的配置项以内存为准即时生效,
 * 同时持久化到本地配置文件的 settings 块;插件启动时异步合并恢复,
 * 不阻塞激活。凭证不经此通道(见 auth 模块)。
 */

import type { Config } from './config'
import type { ConfigManager, StoredConfig } from './config-manager'
import { CONFIG_FILE_VERSION, REPORT_INTERVAL_MAX_SECONDS, SUPPORTED_LANGUAGES } from './constants'

/* Web 可编辑的配置子集(不含凭证;语言跟随 dsh web,不提供配置项) */
/* 配置值类型与范围校验:返回第一个不合法的键名, 全部合法时返回 null.
   Web 写入通道, 工具通道与启动时合并持久化设置共用这一份判定: 三处各写一份时,
   新增键漏改任一通道就会被放行(例如布尔项被写成字符串, 真值判定下静默生效) */
const BOOLEAN_KEYS = ['enabled', 'reportEnabled', 'includeTokens', 'includePrompts', 'debug', 'tableBorders'] as const
const ENUM_VALUES: Partial<Record<keyof WebConfigPatch, readonly string[]>> = {
  digitGrouping: ['thousand', 'myriad'],
}
export function validateConfigPatch(patch: WebConfigPatch): string | null {
  for (const key of BOOLEAN_KEYS) {
    const value = patch[key]
    if (value !== undefined && typeof value !== 'boolean') return key
  }
  const interval = patch.reportInterval
  /* 秒级整数, 且不许超过上限: 超过 setInterval 可表示的毫秒上限会被当成 1ms, 退化成每毫秒推一轮 */
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1 || interval > REPORT_INTERVAL_MAX_SECONDS)) return 'reportInterval'
  for (const [key, allowed] of Object.entries(ENUM_VALUES) as [keyof WebConfigPatch, readonly string[]][]) {
    const value = patch[key]
    if (value !== undefined && !allowed.includes(String(value))) return String(key)
  }
  return null
}

export type WebConfigPatch = Partial<Pick<
  Config,
  'enabled' | 'reportInterval' | 'reportEnabled'
  | 'includeTokens' | 'includePrompts' | 'debug' | 'tableBorders' | 'digitGrouping'
>>

/* settings 块中与 Config 字段一致的持久化形态(可缺省,缺失表示未覆盖) */
export type StoredSettings = StoredConfig['settings']

export class RuntimeConfig {
  private current: Config
  private readonly listeners = new Set<(config: Config) => void>()
  /* 写入串行化: 每次 update 都是"读盘 settings -> 叠加本次补丁 -> 落盘",
     并发调用会各自基于同一份旧内容计算, 后完成者把先完成者的键整块覆盖,
     内存与磁盘同时丢掉那一项(重启也回不来) */
  private writeChain: Promise<void> = Promise.resolve()
  /* 启动窗口内已经被 Web/工具改过的键: mergeStored 恢复旧盘值时不能把它们盖回去 */
  private readonly updatedKeys = new Set<keyof WebConfigPatch>()

  constructor(initial: Config, private readonly configManager: ConfigManager) {
    this.current = { ...initial }
  }

  /* 当前生效配置(cordis 配置与 Web 覆盖的合并) */
  get(): Config {
    return this.current
  }

  /* 应用 Web 写入:更新内存、持久化 settings 块并通知订阅者.
     多次写入排队执行: 后一次在前一次落盘后的磁盘内容上叠加, 不会互相覆盖 */
  update(patch: WebConfigPatch): Promise<Config> {
    for (const key of Object.keys(patch) as (keyof WebConfigPatch)[]) this.updatedKeys.add(key)
    const run = this.writeChain.then(async () => {
      const next = { ...this.current, ...patch }
      /* 先落盘再改内存: 落盘失败时内存配置与订阅者仍与磁盘一致, 不会出现"界面显示已改、重启回退" */
      await this.persist(patch)
      this.current = next
      this.notify()
    })
    /* 链上只保留"已完成"语义: 一次失败不能卡住后续写入, 失败仍原样抛给调用方 */
    this.writeChain = run.then(() => undefined, () => undefined)
    return run.then(() => this.current)
  }

  /* 启动时合并持久化的 Web 覆盖(异步调用,失败静默保留 cordis 配置).
     与 update 共用写队列: 否则启动窗口内先到的 Web 写入会被随后的磁盘旧值覆盖回内存 */
  mergeStored(settings: StoredSettings | undefined): Promise<void> {
    const run = this.writeChain.then(async () => {
      if (!settings) return
    const patch: WebConfigPatch = {}
    for (const key of Object.keys(settings) as (keyof WebConfigPatch)[]) {
      const value = settings[key]
      if (value !== undefined) patch[key] = value as never
    }
    /* 从磁盘恢复的 settings 也要过一遍类型与范围校验: 手工改文件写进越界值或类型错误时不能直接生效.
       逐个剔除, 而不是只剔第一个 —— 否则一处越界会把其余非法键一起放行 */
    for (;;) {
      const invalid = validateConfigPatch(patch)
      if (invalid === null) break
      delete patch[invalid as keyof WebConfigPatch]
    }
    /* 语言只接受白名单值: 持久化文件里的非法值不能生效, 否则翻译加载失败并静默回退中文 */
    const stored = patch as { locale?: unknown }
    if (stored.locale !== undefined
      && (typeof stored.locale !== 'string' || !(SUPPORTED_LANGUAGES as readonly string[]).includes(stored.locale))) {
      delete stored.locale
    }
      for (const key of this.updatedKeys) delete patch[key]
      if (Object.keys(patch).length === 0) return
      this.current = { ...this.current, ...patch }
      this.notify()
    })
    this.writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /* 订阅配置变更;返回取消订阅函数 */
  onChange(listener: (config: Config) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private async persist(patch: WebConfigPatch): Promise<void> {
    /* 只提交本次显式改动的键, 由配置管理器持锁重读磁盘后逐键合并:
       先 load 再整块 save 会把 load 之后其它 profile 刚改的其它键按旧快照写回 */
    const manager = this.configManager as Partial<ConfigManager>
    if (typeof manager.updateSettings === 'function') {
      await manager.updateSettings(patch)
      return
    }
    /* 仅实现旧接口的最小替身: 只提交本次补丁键, 让按时间戳的按键合并保留磁盘上的其它键 */
    const stored = await this.configManager.load()
    await this.configManager.save({
      ...(stored ?? { version: CONFIG_FILE_VERSION, settings: {} }),
      version: CONFIG_FILE_VERSION,
      settings: patch as StoredSettings,
      settingsUpdatedAt: Date.now(),
    })
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener(this.current)
  }
}
