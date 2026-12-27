/*
 * dsh-wakatime-plugin 插件入口
 * 作者: JularDepick
 *
 * 将 DSH 的 AI 交互量化并上报至 WakaTime: 监听 session/event 采集
 * Token 用量、思考时长、工具调用与提示词字符, 心跳入待发送队列由定时器按批推送;
 * 本地只有一份数据, 与凭证无关(更换凭证不丢本地数据);
 * 凭证分两槽(写入槽 API Key 上报心跳, 读取槽 OAuth 令牌拉取账号与战绩), 经小后端
 * (config-manager + webui 路由)管理, 只允许覆盖写入, 任何读取面不回显明文;
 * 工具面提供 config/logout/status/stats.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AuthManagerImpl } from './auth'
import { SessionEventCollector } from './collector'
import { Config } from './config'
import type { Config as ConfigType } from './config'
import { ConfigManagerImpl, resolveConfigDir } from './config-manager'
import { DEFAULT_LANGUAGE, DELIVERY_LEASE_FILE_NAME, DELIVERY_LOCK_FILE_NAME, ENV_DEBUG, OFFLINE_FLUSH_INTERVAL_MS, REPORT_INTERVAL_MAX_SECONDS } from './constants'
import { HeartbeatEngineImpl } from './heartbeat'
import type { PendingHeartbeatEntry } from './heartbeat'
import { FetchHttpClient } from './http'
import { LocalStore } from './local-store'
import { resolveStatsView } from './local-store/resolve'
import { ProjectDetector } from './project'
import { RuntimeConfig } from './runtime-config'
import { StatsTracker } from './stats'
import { DeliveryLease } from './storage/lease'
import { CloudSync } from './sync'
import { WakatimeTools } from './tools'
import { setLanguage } from './translation'
import { attachWebUi } from './webui'

export const name = 'wakatime'

/* 工具注册依赖 tools 服务 */
export const inject = ['tools']

export { Config }

/* 导出模块类: 便于复用与测试 */
export { AuthManagerImpl, pickUsername } from './auth'
/* 凭证格式识别(宿主与浏览器端共用)也在此导出, 便于回归脚本与外部工具复用同一口径 */
export { detectCredentialType, detectSlotCredential, maskCredential } from './credential-format'
/* 同账号取证: 便于回归脚本用小预算覆盖"预算耗尽一律 unknown"分支 */
export { probeSameAccount } from './auth/same-account'
/* 官方 WakaTime 配置文件解析: 便于回归脚本覆盖路径回退与 INI 解析 */
export { parseWakatimeCfgApiKey, readWakatimeCfgApiKey } from './auth/wakatime-cfg'
export { LocalStore, emptyStore, normalizeStore } from './local-store'
export type { LegacySource, StoreFile } from './local-store'
export { resolveStatsView } from './local-store/resolve'
export type { StatsView } from './local-store/resolve'
export { SessionEventCollector } from './collector'
export { ConfigManagerImpl } from './config-manager'
export { HeartbeatEngineImpl, normalizePendingState } from './heartbeat'
export { coalescePendingQueue, compressPendingQueue, mergeAdjacentEntries } from './heartbeat/compress'
export { heartbeatMergeKeyOf, heartbeatWindowKeyOf, withinHeartbeatWindow } from './heartbeat/identity'
export { mergeStore } from './local-store/merge'
export { FetchHttpClient } from './http'
export { DeliveryLease } from './storage/lease'
export { WakaTimeError } from './http'
export { ProjectDetector } from './project'
export { RuntimeConfig } from './runtime-config'
export { StatsTracker, normalizeTotals, emptyTotals } from './stats'
export { CloudSync } from './sync'
export { WakatimeTools } from './tools'
export { translate, setLanguage, getLanguage } from './translation'

/* 并发单飞: 同一时刻的重复调用共享同一次执行与结果, 完成后释放(失败可重试); 供迁移与回灌整体去重 */
export function singleFlight<T>(task: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined
  return () => {
    if (inFlight !== undefined) return inFlight
    const run = task()
    inFlight = run
    const clear = (): void => { if (inFlight === run) inFlight = undefined }
    void run.then(clear, clear)
    return run
  }
}

/* 读取共享队列视图: 先按 mtime 并入其它进程落盘, 再给出合并视图与本进程增量.
   未来版本/待迁移旧数据/不可读时磁盘队列不可信, 返回 null 阻止其经共享视图进入引擎重推;
   本进程新产生的心跳仍留在自己的内存队列中正常上报 */
export async function readSharedQueueView(store: LocalStore): Promise<{ queue: PendingHeartbeatEntry[]; retired: Record<string, number> } | null> {
  await store.reloadIfChanged()
  if (!store.canRestorePending()) return null
  const snapshot = store.snapshot()
  return { queue: snapshot.pending.queue, retired: snapshot.retired }
}

export function apply(ctx: Context, config: ConfigType) {
  /* 按配置初始化界面语言(回退默认语言) */
  setLanguage(config.locale || DEFAULT_LANGUAGE)

  const logger = ctx.logger as { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void } | undefined

  /* 装配模块 */
  const http = new FetchHttpClient()
  /* 调试开关(配置项或环境变量): info 级插件日志受它控制, warn/error 始终转发, 开关改动即时生效.
     转发器要在配置管理器之前建好(配置管理器构造时就要拿到告警闭包), 而开关判断依赖运行期配置,
     故用一层可后置的引用打破这个环: 声明顺序固定, 取值时才读 */
  let debugEnabled = (): boolean => false
  const pluginLogger = logger === undefined ? undefined : {
    info: (message: string) => { if (debugEnabled()) logger.info?.(message) },
    warn: (message: string) => { logger.warn?.(message) },
    error: (message: string) => { logger.error?.(message) },
  }
  /* 凭证与配置文件写入失败必须可见:归档失败会中止写入,若再静默就会变成"保存成功但重启丢失" */
  const configManager = new ConfigManagerImpl((message) => { pluginLogger?.warn?.(message) })
  const runtimeConfig = new RuntimeConfig(config, configManager)
  debugEnabled = (): boolean => runtimeConfig.get().debug || process.env[ENV_DEBUG] === '1'
  const auth = new AuthManagerImpl(http, configManager, pluginLogger)
  const store = new LocalStore({ logger: pluginLogger })
  /* 多 profile 共享队列: 同一数据目录同一时刻只允许一个进程推送; 租约文件与数据文件同目录 */
  const lease = new DeliveryLease({
    path: join(resolveConfigDir(), DELIVERY_LEASE_FILE_NAME),
    lockPath: join(resolveConfigDir(), DELIVERY_LOCK_FILE_NAME),
    ownerId: randomUUID(),
  })
  const heartbeat = new HeartbeatEngineImpl(http, async () => auth.getWriteAuthHeader(), {
    enabled: config.enabled,
    includeTokens: config.includeTokens,
    includePrompts: config.includePrompts,
    logger: pluginLogger,
    onPendingChange: (state) => { store.setPending(state) },
    /* 条目送达/被窗口归并/被压缩掉后登记墓碑, 防止其它进程陈旧视图把已出队键写回 */
    onRetire: (entries) => { store.markRetired(entries) },
    /* 失败任务被重试/淘汰后登记任务 id 墓碑, 陈旧失败快照不能把它插回 */
    onRetireFailed: (ids) => { store.markFailedRetired(ids) },
    /* 其它进程已重试/淘汰的任务不再从本进程陈旧失败行重复入队 */
    isFailedTaskRetired: (id) => store.isFailedTaskRetired(id),
    /* 自动上报关闭后本轮结束即交还租约, 避免停用 owner 持续续期阻塞其它 profile */
    autoReportingEnabled: () => {
      const current = runtimeConfig.get()
      return current.enabled && current.reportEnabled
    },
    /* 吸收共享合并视图时同步对齐内存与基线, 防止磁盘已含计数被再次当作本进程增量叠加 */
    onSharedAdopted: (state) => { store.adoptSharedPending(state) },
    shared: {
      pull: () => readSharedQueueView(store),
      acquire: () => lease.acquire(),
      release: () => lease.release(),
    },
  })
  const stats = new StatsTracker({ onChange: (totals) => { store.setStats(totals) } })
  const project = new ProjectDetector()
  const collector = new SessionEventCollector({
    heartbeat, stats, project, logger: pluginLogger,
    /* 事件去重水位持久化到数据文件, 插件重载或进程重启后重放历史事件仍能忽略 */
    onEventSeq: (sessionId, seq) => { store.recordEventSeq(sessionId, seq) },
  })
  const cloudSync = new CloudSync(http, auth, pluginLogger)
  const resolveStats = () => resolveStatsView(store.snapshot())
  const tools = new WakatimeTools({
    auth,
    runtimeConfig,
    resolveStats,
    refresh: () => store.reloadIfChanged(),
    transmission: () => heartbeat.transmissionStatus(),
    dataReadOnly: () => store.isWriteBlocked(),
    legacyStatus: () => store.legacyStatus() !== null,
  })

  /* 启动载入完成信号: 载入完成前不推送, 避免与初始载入互相覆盖丢数 */
  let markStoreReady!: () => void
  const storeReady = new Promise<void>((resolve) => { markStoreReady = resolve })

  /* 凭证变更: 云端快照属于账号, 换凭证后作废并自动重新同步; 本地数据保留 */
  /* 凭证变更代次: 快速连续换/清凭证时只允许最新代次的同步结果写回云端快照 */
  let credentialEpoch = 0
  const handleCredentialChange = async (): Promise<void> => {
    await storeReady
    const epoch = ++credentialEpoch
    /* 凭证换过就把"被服务端拒绝"的运行态清掉: 否则队列为空时修好凭证后横幅会一直挂着 */
    heartbeat.resetTransmissionState()
    /* 进程内同步缓存持有旧凭证原文, 换/清凭证后一并丢弃 */
    cloudSync.reset()
    store.setCloud(null)
    const data = await cloudSync.sync({ force: true })
    if (data !== null && epoch === credentialEpoch) {
      store.setCloud(data)
      store.save()
    }
  }

  /* 推送一轮: 定时上报关闭时不自动推送(心跳留在队列, 重新开启后继续);
     定时器与非 await 调用点统一走 void 调用, 故把异常收在这里, 避免未处理的 rejection */
  const pushOnce = async (): Promise<void> => {
    await storeReady
    if (!runtimeConfig.get().reportEnabled) return
    await heartbeat.push()
  }

  /* 安全包装: 任何非预期异常(令牌提供方抛错等)只留痕, 不冒泡成未处理 rejection */
  const pushSafely = (): void => {
    pushOnce().catch((error: unknown) => {
      logger?.warn?.(`[wakatime] push round failed: ${String(error)}`)
    })
  }

  /* 卸载: 先把实时数据与待发送状态写回存储, 再写盘(顺序有依赖, 放在同一个 effect 内);
     清理函数返回 Promise, 由框架 await 后再结束卸载, 避免落盘进行中进程已退出.
     必须在本文件里最早注册: Cordis 按注册逆序清理, 最早注册的最后执行, 采集监听与
     两个定时器那时已被摘除, 不会在快照之后再入队(否则那几条心跳只存在于内存) */
  ctx.effect(() => async () => {
    /* 先在有限预算内等在途请求结算(结果未知的条目会带 retryAt 落盘, 重启后不立即重发) */
    await heartbeat.whenIdle()
    store.setStats(stats.drain())
    store.setPending(heartbeat.pendingState())
    try {
      await store.flush()
    } finally {
      /* 永久关闭发送所有权租约, 让其它 profile 下一轮可接手; 在途 push 循环不能再次取得 */
      await lease.close()
    }
  })

  /* 事件采集: 监听器为效果, 卸载自动移除; 卸载清理时先把聚合窗口冲刷入队再走统一落盘 */
  collector.attach(ctx)
  ctx.effect(() => () => { collector.flushPending() })

  /* 工具注册: inject 保证 tools 服务就绪 */
  tools.register(ctx)

  /* 定时推送定时器(启动时一次 + 每 reportInterval 秒); 间隔变化时重建.
     disposed 挡住卸载窗口内到达的配置写入: 否则会在清理之后新建一个永不清理的定时器 */
  let reportTimer: ReturnType<typeof setInterval> | undefined
  let disposed = false
  /* 自动上报开启态: 由开到关时释放已持有的发送租约(仅 release, 重新开启后仍可再竞争) */
  let reportingActive = runtimeConfig.get().enabled && runtimeConfig.get().reportEnabled
  const scheduleReport = (): void => {
    if (disposed) return
    if (reportTimer !== undefined) clearInterval(reportTimer)
    /* 上下界都在消费点兜一次: 手工改 config.json 或 cordis 配置可能绕过写入通道的校验,
       超过 setInterval 可表示的毫秒上限会被 Node 当成 1ms, 退化成每毫秒推一轮 */
    const requested = runtimeConfig.get().reportInterval
    /* NaN 会穿透 Math.min/Math.max 变成 NaN, setInterval(NaN) 退化成 1ms: 先按有限数判定再夹上下界 */
    const seconds = Number.isFinite(requested) ? Math.min(REPORT_INTERVAL_MAX_SECONDS, Math.max(1, requested)) : REPORT_INTERVAL_MAX_SECONDS
    const intervalMs = seconds * 1000
    reportTimer = setInterval(() => { pushSafely() }, intervalMs)
    /* 定时器不持有事件循环: 宿主退出时不因插件定时器而多等一轮 */
    reportTimer.unref?.()
  }

  /* Web 配置变更即时生效(心跳选项/界面语言/上报定时器) */
  ctx.effect(() => runtimeConfig.onChange((next) => {
    heartbeat.updateOptions({
      enabled: next.enabled,
      includeTokens: next.includeTokens,
      includePrompts: next.includePrompts,
    })
    setLanguage(next.locale || DEFAULT_LANGUAGE)
    const nextReportingActive = next.enabled && next.reportEnabled
    if (reportingActive && !nextReportingActive) {
      void lease.release().catch((error: unknown) => {
        logger?.warn?.(`[wakatime] failed to release delivery lease: ${String(error)}`)
      })
    }
    reportingActive = nextReportingActive
    scheduleReport()
  }))

  /* 凭证变更(Web 保存/清除或工具写入)后作废旧账号的云端快照并重新同步 */
  ctx.effect(() => auth.onChange(() => { void handleCredentialChange() }))

  /* 启动时恢复 Web 设置页写入的配置: 与本地数据载入一起完成后再放开首轮推送 */
  const restoreConfig = configManager.load()
    .then((stored) => (stored?.settings ? runtimeConfig.mergeStored(stored.settings) : undefined))
    .catch(() => { /* 恢复失败静默, 保留 cordis 配置 */ })

  /* 启动时读取本地数据: 恢复战绩与待发送状态(合并语义, 启动瞬间已入队的心跳不会被覆盖) */
  const restoreStore = async (): Promise<void> => {
    await store.load()
    /* 合并持久化事件水位与载入窗口内已处理过的事件水位, 并写回存储 */
    collector.seedEventWatermarks(store.eventWatermarks())
    store.setEventWatermarks(collector.eventWatermarks())
    stats.seed(store.stats())
    /* 只读运行(高版本文件/待迁移/读不出)时磁盘上的队列不该被本进程重新推送,
       否则每次启动都会把这批重复上报一次; 图表展示仍走 diskView */
    if (store.canRestorePending()) heartbeat.restorePending(store.pending())
    /* 把载入窗口内已经产生的实时数据写回存储, 避免启动竞态造成丢数 */
    store.setStats(stats.totals())
    store.setPending(heartbeat.pendingState())
    store.save()
  }
  /* 载入完成(成功或失败)后才放开推送 */
  void Promise.all([restoreStore().catch((error: unknown) => {
    /* 载入失败时本进程只读运行(store.ready 未置位, 后续不写盘): 必须留痕,
       否则界面显示全 0 而宿主日志与状态面都看不出原因 */
    logger?.warn?.('[wakatime] failed to restore local data: ' + String(error))
  }), restoreConfig])
    .finally(() => { markStoreReady() })

  /* 首轮推送 + 定时推送循环; 待发送队列补推独立定时(留出重试节奏) */
  ctx.effect(() => {
    scheduleReport()
    pushSafely()
    const offlineTimer = setInterval(() => { pushSafely() }, OFFLINE_FLUSH_INTERVAL_MS)
    offlineTimer.unref?.()
    return () => {
      disposed = true
      if (reportTimer !== undefined) clearInterval(reportTimer)
      clearInterval(offlineTimer)
    }
  })


  /* Web UI 路由(小后端; web profile 提供 webserver 服务时挂载) */
  /* 迁移旧版数据: 写盘由 LocalStore 完成, 这里把旧战绩与旧待发队列回灌运行时,
     本进程启动后采集的实时数据保持不变(两者相加才是合并后的总量) */
  /* 迁移与回灌整体单飞: 两个标签页/两个 profile 同时确认时只执行一次 restorePending,
     第二个并发调用等待同一个结果并返回成功, 旧待发队列的计数不会翻倍 */
  const migrateLegacy = singleFlight(async (): Promise<boolean> => {
    const legacy = await store.migrateLegacy()
    if (legacy === null) return false
    stats.seed(legacy.stats)
    heartbeat.restorePending(legacy.pending)
    store.setStats(stats.totals())
    store.setPending(heartbeat.pendingState())
    store.save()
    return true
  })

  attachWebUi(ctx, { runtimeConfig, configManager, auth, heartbeat, sync: cloudSync, store, migrate: migrateLegacy, logger: pluginLogger })

  if (debugEnabled()) {
    logger?.info?.('[wakatime] plugin active')
  }
}
