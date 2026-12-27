/*
 * 配置管理模块类型定义
 * 作者: JularDepick
 *
 * 0.5.0 起本地保存两槽凭证(写入槽 API Key, 读取槽 OAuth 令牌), 每槽可独立更换与清除;
 * 本地数据与凭证无关, 故清除凭证不影响战绩. 明文只在本文件与 host 进程内出现.
 */

import { CONFIG_FILE_VERSION } from '../constants'

/* 已保存的凭证(明文不回显): 每槽一份 */
export interface StoredCredentialSlot {
  /* 凭证原文(仅本地保存) */
  secret: string
  /* 凭证类型: 写入槽固定 api_key, 读取槽固定 oauth */
  type: 'api_key' | 'oauth'
  /* 该槽凭证最后一次写入时刻(Unix 毫秒): 多进程合并时取较新的一侧 */
  updatedAt: number
}

/* 两槽同账号的取证结论; 记录取证时的两槽时间戳, 与当前槽位不符即视为失效 */
export interface StoredSameAccount {
  verdict: 'same' | 'different' | 'unknown'
  writeUpdatedAt: number
  readUpdatedAt: number
  checkedAt: number
}

/* settings 块: 只记录用户在界面上显式改过的键(可缺省).
   缺省的键回落到 cordis.yml 的配置, 因此这里不能写入默认值, 否则界面上任意一次写入
   都会把全部配置项钉死, 之后修改 cordis.yml 静默失效 */
export interface StoredSettings {
  enabled?: boolean
  reportInterval?: number
  reportEnabled?: boolean
  includeTokens?: boolean
  includePrompts?: boolean
  debug?: boolean
  /* 战绩表边框开关(纯展示项) */
  tableBorders?: boolean
  /* 数位分隔符(纯展示项) */
  digitGrouping?: 'thousand' | 'myriad'
  /* host 工具文案语言(Web UI 语言跟随 dsh web) */
  locale?: string
}

/* 本地持久化配置 */
export interface StoredConfig {
  /* 结构版本(用于数据迁移判定, 当前为 CONFIG_FILE_VERSION) */
  version: number
  /* 写入槽凭证(API Key, 心跳上报) */
  writeCredential?: StoredCredentialSlot
  /* 写入槽最后一次变更(写入或清除)时刻(Unix 毫秒) */
  writeCredentialUpdatedAt?: number
  /* 读取槽凭证(OAuth 令牌, 账号资料与云端战绩) */
  readCredential?: StoredCredentialSlot
  /* 读取槽最后一次变更(写入或清除)时刻(Unix 毫秒) */
  readCredentialUpdatedAt?: number
  /* settings 最后一次变更时刻(Unix 毫秒) */
  settingsUpdatedAt?: number
  /* 最近一次验证成功时的账号资料(由读取槽解析, 缓存, 仅展示用) */
  userId?: string
  username?: string
  accountUpdatedAt?: number
  /* 最近一次保存写入槽时探测到的写权限 */
  writeScope?: 'ok' | 'missing' | 'unknown'
  /* 两槽同账号的取证结论(带取证时的槽位时间戳) */
  sameAccount?: StoredSameAccount
  settings: StoredSettings
}

/* refreshState() 的结果: changed=false 表示磁盘未变(沿用调用方缓存);
   changed=true 时 config 是当前可用的最新配置, null 表示磁盘已无可用配置(缺失/不可读/损坏/未来结构) */
export interface ConfigRefreshResult {
  changed: boolean
  config: StoredConfig | null
}

/* 配置管理器对外能力 */
export interface ConfigManager {
  /* 读取配置,不存在时返回 null;旧结构在此完成一次性迁移 */
  load(): Promise<StoredConfig | null>
  /* 写入配置:持锁读盘 -> 与磁盘内容合并 -> 原子写入;返回合并后的最终配置 */
  save(config: StoredConfig): Promise<StoredConfig>
  /* 检测其它进程是否改过文件(mtime 变化), 有变化时返回合并后的配置, 否则返回 null */
  refresh(): Promise<StoredConfig | null>
  /* 与 refresh 同源, 但区分"磁盘未变"与"已无可用配置": 认证层据此清空或重载凭证缓存.
     force=true 时忽略 mtime 缓存强制重读(异步解析账号名后需要按磁盘最新内容核对读取槽) */
  refreshState(force?: boolean): Promise<ConfigRefreshResult>
  /* 只按补丁更新 settings 的键: 持锁重读磁盘后只覆盖补丁里的键, 其余键保留磁盘最新值 */
  updateSettings(patch: Partial<StoredSettings>): Promise<StoredConfig>
  /* 当前是否只读运行(磁盘结构版本高于本插件支持版本时禁止写盘): 供状态接口与界面提示 */
  isReadOnly(): boolean
  /* 最近一次读取是否因权限/占用失败(文件可能存在且带凭证) */
  isUnreadable(): boolean
}

export { CONFIG_FILE_VERSION }
