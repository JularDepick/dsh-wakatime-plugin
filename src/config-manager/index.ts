/*
 * 配置管理模块实现
 * 作者: JularDepick
 *
 * 凭证与配置以 JSON 持久化于用户目录(默认 ~/.dsh/plugins/wakatime/config.json),
 * 目录与文件权限尽力收紧. 本地按槽至多各保存一份凭证(写入槽 API Key + 读取槽 OAuth 令牌).
 * 同一数据目录可能被多个 dsh profile 进程同时写入, 因此:
 * - 写操作先抢文件锁, 持锁后重读磁盘并与本次写入按变更时刻合并;
 * - 写入走临时文件 + rename 原子替换;
 * - refresh() 按 mtime 检测其它进程的改动, 供读取面按需同步;
 * - 读取时若当前结构归一化失败, 交给 migrate 模块做一次性迁移并立即落盘.
 */

import { chmod, mkdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_DIR_NAME, CONFIG_FILE_NAME, CONFIG_FILE_VERSION, CONFIG_LOCK_FILE_NAME, ENV_CONFIG_DIR, ENV_DSH_HOME, STORAGE_LOCK_BACKOFF_MS, STORAGE_LOCK_RENEW_MS, STORAGE_LOCK_RETRIES, STORAGE_LOCK_TTL_MS } from '../constants'
import { ConfigReadOnlyError } from '../errors'
import { migrateStoredConfig } from '../migrate'
import { archiveFileWithPath, cleanupStaleTempFiles, fileMtime, fileSize, readJsonFileState, withFileLock, writeFileAtomic } from '../storage'
import { mergeConfig, mergeSettings, normalizeStoredConfig } from './merge'
import type { ConfigManager, ConfigRefreshResult, StoredConfig, StoredSettings } from './types'

/* 锁参数:同一目录下的多进程共用同一套等待策略 */
const LOCK_OPTIONS = { ttlMs: STORAGE_LOCK_TTL_MS, retries: STORAGE_LOCK_RETRIES, backoffMs: STORAGE_LOCK_BACKOFF_MS, renewMs: STORAGE_LOCK_RENEW_MS }

/* dsh home:DSH_HOME 优先,回退用户主目录(主目录不可用时回退进程工作目录) */
function dshHome(): string {
  const fromEnv = process.env[ENV_DSH_HOME]?.trim()
  if (fromEnv) return fromEnv
  return join(homedir() || process.cwd(), '.dsh')
}

/* 配置目录:环境变量覆盖优先(空串视为未设置),否则置于 dsh home 的 plugins 下 */
export function resolveConfigDir(): string {
  const fromEnv = process.env[ENV_CONFIG_DIR]?.trim()
  return fromEnv || join(dshHome(), 'plugins', CONFIG_DIR_NAME)
}

function configPath(): string {
  return join(resolveConfigDir(), CONFIG_FILE_NAME)
}

/* 旧配置文件的归档标签: 按结构版本号区分(0.4.x 单令牌结构为 3, 更早为 2) */
function legacyArchiveLabel(value: unknown): string {
  const version = typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>).version
    : undefined
  return version === 3 ? 'v3' : 'v2'
}

/* 磁盘配置的结构版本是否高于本插件支持版本:
   这种情况按"不认识"处理(只读运行, 不归档不重建), 与数据文件同一口径 ——
   否则旧版本进程会把新结构当成损坏文件归档重建, 直接抹掉新版本写入的凭证 */
function isFutureConfigVersion(value: unknown): boolean {
  const version = typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>).version
    : undefined
  return typeof version === 'number' && version > CONFIG_FILE_VERSION
}

export class ConfigManagerImpl implements ConfigManager {
  /* 串行化本进程内的写操作 */
  private writeQueue: Promise<unknown> = Promise.resolve()
  /* 告警出口:由装配处注入宿主 logger,让归档失败与写失败不再静默 */
  constructor(onError?: (message: string) => void) {
    this.onError = onError
  }
  /* 上次读到的文件内容与其 mtime:作为合并基线并用于检测外部改动 */
  private lastKnown: StoredConfig | null = null
  private mtime: number | null = null
  private lastKnownSize: number | null = null
  /* 写入失败告警出口(可选):不注入时静默,注入后由宿主日志可见 */
  private onError?: (message: string) => void
  /* 只读运行标记: 磁盘结构版本高于本插件支持版本时置位, 期间禁止写盘且不归档 */
  private readOnly = false
  /* 最近一次读取是否因权限/占用失败(与"文件不存在"区分: 后者意味着确实没有凭证) */
  private unreadable = false

  /* 当前是否只读运行:供状态接口与界面提示 */
  isReadOnly(): boolean {
    return this.readOnly
  }

  /* 最近一次读取是否因权限/占用而失败: 与"文件不存在"不同, 此时磁盘上可能仍有凭证 */
  isUnreadable(): boolean {
    return this.unreadable
  }

  async load(): Promise<StoredConfig | null> {
    const path = configPath()
    /* 与数据文件同口径: 进程在写完临时文件后被杀死会留下原子写残留, 启动时清掉 */
    await cleanupStaleTempFiles(path)
    const file = await readJsonFileState(path)
    if (isFutureConfigVersion(file.value)) {
      this.readOnly = true
      this.unreadable = false
      this.onError?.('[wakatime] config file structure version is newer than this plugin supports, running read-only')
      this.lastKnown = null
      this.mtime = await fileMtime(path)
      this.lastKnownSize = await fileSize(path)
      return null
    }
    if (file.state === 'unreadable') {
      /* 读不出时不能记 mtime: 否则 refresh 认为"文件没变"而跳过重读, 本进程会终生当作未配置 */
      this.unreadable = true
      this.lastKnown = null
      this.mtime = null
      this.onError?.('[wakatime] config file is not readable, will retry on next read')
      return null
    }
    this.unreadable = false
    const current = normalizeStoredConfig(file.value)
    /* 结构又回到本插件能识别的版本(例如用户把未来的文件换掉): 解除只读, 不必等到重启 */
    /* 走到这里说明文件可读且不是未来版本: 无论旧结构、损坏还是缺失都由写入路径负责归档重建,
       只读标记一律复位, 否则文件从未来版本变成损坏后会一直误报只读 */
    this.readOnly = false
    if (current === null) {
      /* 旧结构交给写入路径在锁内归档并迁移; 损坏或结构未知同样由写入路径归档 */
      const migrated = migrateStoredConfig(file.value)
      if (migrated !== null) return this.save(migrated)
    }
    this.lastKnown = current
    this.mtime = await fileMtime(path)
    this.lastKnownSize = await fileSize(path)
    return current
  }

  save(config: StoredConfig): Promise<StoredConfig> {
    return this.enqueueWrite((disk) => mergeConfig(disk ?? this.lastKnown, config))
  }

  /* 按补丁合并写入 settings: 只覆盖补丁里给出的键, 其余键取持锁后重读的磁盘最新值.
     RuntimeConfig 并发更新不同键时各带各的补丁, 不会把旧快照里的其它键当成本次值写回 */
  updateSettings(patch: Partial<StoredSettings>): Promise<StoredConfig> {
    return this.enqueueWrite((disk) => mergeSettings(disk, patch))
  }

  /* 串行执行一次写盘: 持锁重读/迁移/原子写/收紧权限的公共部分.
     apply 拿到锁内归一化后的磁盘配置(文件缺失或损坏归档后为 null), 返回最终要落盘的内容 */
  private enqueueWrite(apply: (disk: StoredConfig | null) => StoredConfig): Promise<StoredConfig> {
    const task = this.writeQueue.then(async () => {
      const dir = resolveConfigDir()
      const path = configPath()
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const written = await withFileLock(join(dir, CONFIG_LOCK_FILE_NAME), LOCK_OPTIONS, async () => {
        /* 持锁后重读:其它进程可能刚写入过凭证或改过设置;
           旧结构或损坏文件在锁内归档(重命名)后再按迁移结果合并 */
        const file = await readJsonFileState(path)
        /* 读不出旧内容就不能写: 直接返回会让调用方(凭证保存/配置写入)把没落盘当成已保存 */
        if (file.state === 'unreadable') throw new Error('config file is not readable')
        /* 结构版本高于本插件: 只读运行, 不归档也不重建.
           判定只看"磁盘此刻的内容", 不在入口处复用旧标记 —— 否则用户换掉/删掉那份文件后,
           本进程会一直以为自己还在只读态, 直到重启为止 */
        if (isFutureConfigVersion(file.value)) {
          if (!this.readOnly) this.onError?.('[wakatime] config file structure version is newer than this plugin supports, running read-only')
          this.readOnly = true
          throw new ConfigReadOnlyError()
        }
        /* 磁盘内容已回到可识别结构: 解除只读标记 */
        this.readOnly = false
        let disk = normalizeStoredConfig(file.value)
        let archivedPath: string | null = null
        if (disk === null) {
          const migrated = migrateStoredConfig(file.value)
          if (migrated !== null) {
            /* 归档失败就不写: 否则旧凭证备份会被覆盖成新结构, 失去回滚余地;
               归档标签按旧文件的结构版本号取(0.4.x 为 v3, 0.3.0 及更早为 v2), 便于回滚时辨认 */
            archivedPath = await archiveFileWithPath(path, legacyArchiveLabel(file.value))
            if (archivedPath === null) throw new Error('failed to archive legacy config file')
            disk = migrated
          } else if (file.state !== 'missing') {
            archivedPath = await archiveFileWithPath(path, 'corrupt')
            if (archivedPath === null) throw new Error('failed to archive unreadable config file')
            disk = null
          }
        }
        const result = apply(disk)
        try {
          await writeFileAtomic(path, JSON.stringify(result, null, 2))
        } catch (error) {
          /* 归档成功但写盘失败: 把归档文件改回原路径, 否则下次启动读不到凭证
             (数据侧的迁移路径同样做回滚, 两处口径保持一致) */
          if (archivedPath !== null) await rename(archivedPath, path).catch(() => {})
          throw error
        }
        this.lastKnown = result
        this.mtime = await fileMtime(path)
        this.lastKnownSize = await fileSize(path)
        return result
      })
      await hardenPathPermissions(dir, path)
      return written
    })
    this.writeQueue = task.catch(() => {})
    /* 写失败必须让调用方知道: 先记一条告警再抛给上层, 由凭证保存/配置写入回失败;
       静默吞掉并返回期望值会让"界面显示已保存、重启后丢失"变成无痕故障 */
    return task.catch((error: unknown) => {
      this.onError?.('[wakatime] failed to persist config file: ' + String(error))
      throw error
    })
  }

  /* 按 mtime 检测外部改动并返回可区分的状态: changed=false 表示磁盘未变(沿用调用方缓存);
     changed=true 时 config 为当前可用配置, null 表示磁盘已无可用配置(缺失/不可读/损坏/未来结构).
     AuthManager 依赖该区分在只读或删除后清空缓存, 并在文件恢复后重新载入 */
  async refreshState(force = false): Promise<ConfigRefreshResult> {
    const path = configPath()
    const mtime = await fileMtime(path)
    if (mtime === null) {
      const changed = this.mtime !== null || this.lastKnown !== null || this.unreadable
      /* 文件被删除(例如用户重装或手工清理): 只读与不可读标记、基线一并复位, 允许重新写盘 */
      this.readOnly = false
      this.unreadable = false
      this.mtime = null
      this.lastKnown = null
      this.lastKnownSize = null
      return { changed, config: null }
    }
    /* mtime 相同但文件大小不同也视为外部替换; 若同大小同 mtime 的内容替换, 仍以强制重读路径兜底 */
    const size = await fileSize(path)
    if (!force && mtime === this.mtime && size === this.lastKnownSize) return { changed: false, config: null }
    const file = await readJsonFileState(path)
    if (file.state === 'unreadable') {
      this.unreadable = true
      this.lastKnown = null
      return { changed: true, config: null }
    }
    this.unreadable = false
    if (isFutureConfigVersion(file.value)) {
      /* 纯读路径同样不归档: 归档会改文件名, 等于替新版本进程做了破坏性操作 */
      if (!this.readOnly) this.onError?.('[wakatime] config file structure version is newer than this plugin supports, running read-only')
      this.readOnly = true
      /* 未来结构下的凭证不可信(用户可能已在更新版本里换过账号): 清掉内存基线,
         让认证面按"未配置"处理, 心跳留在队列而不是按旧凭证推进别的账号 */
      this.lastKnown = null
      this.mtime = mtime
      this.lastKnownSize = size
      return { changed: true, config: null }
    }
    /* 可读且不是未来结构: 解除只读标记, 否则未来文件换成损坏/旧结构后会一直误报只读 */
    this.readOnly = false
    const disk = normalizeStoredConfig(file.value) ?? migrateStoredConfig(file.value)
    this.mtime = mtime
    this.lastKnownSize = size
    if (!disk) {
      /* 损坏或结构未知: 读路径只按无配置处理, 不在这里归档改名 ——
         状态查询等纯读操作不应该移动用户的文件, 归档留给写入路径(那里持锁且失败可回滚) */
      this.lastKnown = null
      return { changed: true, config: null }
    }
    /* 按变更时刻合并:外部新增的凭证与本次内存变化都要保留 */
    const merged = this.lastKnown === null ? disk : mergeConfig(disk, this.lastKnown)
    this.lastKnown = merged
    this.lastKnownSize = size
    return { changed: true, config: merged }
  }

  async refresh(): Promise<StoredConfig | null> {
    const result = await this.refreshState()
    return result.changed ? result.config : null
  }
}

/* POSIX 下显式收紧目录与文件权限(已存在文件的 mode 不会因写入而改变);
   Windows 无 POSIX mode,权限依赖用户目录 ACL,此处跳过;收紧失败不影响写入结果 */
export async function hardenPathPermissions(dir: string, path: string): Promise<void> {
  if (process.platform === 'win32') return
  try {
    await chmod(dir, 0o700)
    await chmod(path, 0o600)
  } catch {
    /* 尽力而为 */
  }
}

export type { ConfigManager, ConfigRefreshResult, StoredConfig, StoredCredentialSlot, StoredSameAccount, StoredSettings } from './types'
