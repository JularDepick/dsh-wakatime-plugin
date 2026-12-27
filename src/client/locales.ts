/*
 * WakaTime 浏览器端字典
 * 作者: JularDepick
 *
 * 语言跟随 dsh web 的 UI 语言切换(web locale id: zh / en),
 * 不单独提供语种选择;字典经 ctx.locale 注册,切换自动生效。
 */

/** 本插件字典键集合(zh/en 两套完整覆盖) */
export type WakatimeKey =
  | 'tab.label'
  | 'status.configured'
  | 'status.notConfigured'
  | 'status.reportingOff'
  | 'status.loggedInAs'
  | 'status.slotWrite'
  | 'status.slotRead'
  | 'status.slotMissing'
  | 'status.slotConfigured'
  | 'status.sameAccountTitle'
  | 'status.sameAccountDetail'
  | 'status.sameAccountEnvDetail'
  | 'status.sameAccountCfgDetail'
  | 'status.readOnlyTitle'
  | 'status.readOnlyDetail'
  | 'status.dataReadOnlyTitle'
  | 'status.dataReadOnlyDetail'
  | 'status.writeSlotMissingTitle'
  | 'status.writeSlotMissingDetail'
  | 'status.sameAccountDifferentTitle'
  | 'credential.title'
  | 'credential.fromEnv'
  | 'credential.fromWakatimeCfg'
  | 'credential.save'
  | 'credential.placeholderApiKey'
  | 'credential.placeholderOauth'
  | 'credential.slotWrite'
  | 'credential.slotRead'
  | 'credential.updatedAt'
  | 'credential.replaced'
  | 'credential.unchanged'
  | 'credential.clear'
  | 'credential.clearConfirm'
  | 'credential.clearFailed'
  | 'credential.cleared'
  | 'credential.clearedWithFallback'
  | 'credential.clearSkipped'
  | 'credential.added'
  | 'credential.partial'
  | 'credential.errEmpty'
  | 'credential.errClientSecret'
  | 'credential.errApiKeyFormat'
  | 'credential.errOauthFormat'
  | 'credential.errUnknownFormat'
  | 'credential.errWrongSlot'
  | 'credential.errEnvLocked'
  | 'credential.errReadScope'
  | 'credential.errWriteScope'
  | 'credential.errNetwork'
  | 'credential.errDifferentAccount'
  | 'credential.errConfigReadonly'
  | 'credential.errPersistFailed'
  | 'credential.saveFailed'
  | 'stats.title'
  | 'stats.promptChars'
  | 'stats.promptEstimate'
  | 'stats.tokenPerSecond'
  | 'stats.thinking'
  | 'stats.outputTokens'
  | 'stats.apiEffective'
  | 'stats.avgOutputSpeed'
  | 'stats.colMetric'
  | 'stats.colValue'
  | 'stats.colNote'
  | 'stats.noteThinking'
  | 'stats.noteOutput'
  | 'stats.noteApiEffective'
  | 'stats.noteAvgOutputSpeed'
  | 'stats.cacheHitTokens'
  | 'stats.noteCacheHitTokens'
  | 'cloud.sync'
  | 'cloud.syncing'
  | 'cloud.syncedAt'
  | 'cloud.never'
  | 'cloud.failed'
  | 'cloud.errNoCredential'
  | 'cloud.errFailed'
  | 'cloud.errRejected'
  | 'cloud.errTimeout'
  | 'cloud.errCredentialChanged'
  | 'logs.title'
  | 'logs.expand'
  | 'logs.collapse'
  | 'logs.empty'
  | 'logs.loading'
  | 'logs.loadFailed'
  | 'logs.count'
  | 'logs.countOne'
  | 'logs.time'
  | 'logs.records'
  | 'logs.result'
  | 'logs.detail'
  | 'logs.success'
  | 'logs.failed'
  | 'logs.retried'
  | 'logs.retry'
  | 'logs.retrying'
  | 'logs.attempts'
  | 'logs.batch'
  | 'logs.retries'
  | 'logs.errCredential'
  | 'logs.errNetwork'
  | 'logs.errResponse'
  | 'logs.errResponseShape'
  | 'logs.errPayload'
  | 'logs.errRateLimit'
  | 'logs.errUnknown'
  | 'status.rejectedShort'
  | 'status.rejectedTitle'
  | 'status.rejectedDetail'
  | 'status.queuedDetail'
  | 'logs.retryUnavailable'
  | 'logs.retryBusy'
  | 'logs.retryFailed'
  | 'logs.legacyHint'
  | 'logs.legacyMigrating'
  | 'logs.legacyDone'
  | 'logs.legacyFailed'
  | 'logs.action'
  | 'config.title'
  | 'config.open'
  | 'config.collapse'
  | 'config.enabled'
  | 'config.reportInterval'
  | 'config.reportEnabled'
  | 'config.includeTokens'
  | 'config.includePrompts'
  | 'config.debug'
  | 'config.tableBorders'
  | 'config.digitGrouping'
  | 'config.digitGroupingThousand'
  | 'config.digitGroupingMyriad'
  | 'config.saving'
  | 'config.groupReporting'
  | 'config.groupSchedule'
  | 'config.groupPayload'
  | 'config.groupDisplay'
  | 'config.groupDiagnostics'
  | 'config.saveFailed'
  | 'config.errReadonly'
  | 'config.invalidValue'
  | 'config.numberInvalid'
  | 'config.numberTooLarge'
  | 'action.refresh'
  | 'state.loading'
  | 'state.loadFailed'
  | 'request.timeout'

type WakatimeDict = Record<WakatimeKey, string>

export const zh: WakatimeDict = {
  'tab.label': 'WakaTime',
  'status.configured': '已配置双槽凭证',
  'status.notConfigured': '凭证未配置完整',
  'status.reportingOff': '上报已关闭',
  'status.loggedInAs': '已登录: {name}',
  'status.slotWrite': '写入槽',
  'status.slotRead': '读取槽',
  'status.slotMissing': '未配置',
  'status.slotConfigured': '已配置',
  'status.sameAccountTitle': '两槽尚未确认是同一个账号',
  'status.sameAccountDetail': '写入槽与读取槽必须属于同一个 WakaTime 用户; 重新保存任一槽时会再次取证',
  'status.sameAccountEnvDetail': '由环境变量提供的槽位无法在界面里取证; 移除对应的环境变量并重启后重新保存该槽即可取证',
  'status.sameAccountCfgDetail': '写入槽由官方 WakaTime 配置(只读回退)提供, 无法在界面完成同账号取证; 将官方配置里的 API Key 填入写入槽并保存后即可取证',
  'status.dataReadOnlyTitle': '本地数据只读',
  'status.dataReadOnlyDetail': '数据文件结构版本高于本插件或当前读不出, 本次运行不会写盘: 战绩与待发送队列在退出时丢失, 请检查数据目录或升级插件后重启',
  'status.readOnlyTitle': '配置文件为更高版本, 当前只读运行',
  'status.readOnlyDetail': '本插件支持的结构版本低于磁盘上的配置文件, 为避免破坏新版本数据, 已禁止写入凭证与设置; 请改用匹配该配置文件的插件版本, 或先手工备份该文件再替换成本插件可读的结构',
  'status.writeSlotMissingTitle': '读取槽已就绪, 还差写入槽的 API Key',
  'status.writeSlotMissingDetail': '心跳上报需要写入槽的 WakaTime API Key; 到 https://wakatime.com/settings/api-key 生成后填入写入槽即可恢复上报, 队列里的心跳不会丢',
  'status.sameAccountDifferentTitle': '两槽不属于同一个账号, 上报已暂停',
  'credential.title': '凭证',
  'credential.fromEnv': '由环境变量提供',
  'credential.fromWakatimeCfg': '由官方 WakaTime 配置提供(只读回退)',
  'credential.save': '保存',
  'credential.placeholderApiKey': '粘贴 WakaTime API Key…',
  'credential.placeholderOauth': '粘贴 OAuth 访问令牌…',
  'credential.slotWrite': '写入槽: API Key(用于上报心跳)',
  'credential.slotRead': '读取槽: OAuth 令牌(用于账号与战绩)',
  'credential.updatedAt': '更新时间',
  'credential.replaced': '已更换凭证',
  'credential.unchanged': '凭证与已保存的一致, 无需重复保存',
  'credential.clear': '清除凭证',
  'credential.clearConfirm': '确认清除?',
  'credential.clearFailed': '清除凭证失败, 请稍后重试',
  'credential.cleared': '已清除凭证, 本地战绩保留',
  'credential.clearedWithFallback': '本地保存的凭证已清除; 写入槽仍由官方 WakaTime 配置提供',
  'credential.clearSkipped': '以下槽位由环境变量提供, 未能清除',
  'credential.added': '已保存凭证',
  'credential.partial': '另一槽尚未配置, 上报仍暂停',
  'credential.errEmpty': '凭证不能为空',
  'credential.errClientSecret': '这是 OAuth 应用密钥(client secret), 两槽都不能用',
  'credential.errApiKeyFormat': 'API Key 形态不符: 应为 waka_ 加 36 位 UUID, 共 41 字符',
  'credential.errOauthFormat': 'OAuth 令牌形态不符: 应以 waka_tok_ 开头, 且长度不小于 20 字符',
  'credential.errUnknownFormat': '无法识别的凭证格式',
  'credential.errWrongSlot': '凭证类型与槽位不符: 写入槽填 API Key, 读取槽填 OAuth 令牌',
  'credential.errEnvLocked': '该槽凭证由环境变量提供(WAKATIME_API_KEY 或 WAKATIME_OAUTH_TOKEN), 其优先级高于本地保存; 请先移除对应环境变量再重启 dsh',
  'credential.errReadScope': '该 OAuth 令牌被服务端拒绝, 无法读取账号与战绩; 请确认复制的是完整令牌',
  'credential.errWriteScope': '该 API Key 被服务端拒绝, 无法写入心跳; 请确认复制的是完整密钥',
  'credential.errNetwork': '验证凭证时网络异常, 请检查网络后重试',
  'credential.errDifferentAccount': '两槽不属于同一个 WakaTime 用户, 已拒绝保存; 若要换账号, 请先清除两槽凭证再依次填入',
  'credential.errConfigReadonly': '配置文件结构版本高于本插件, 当前只读运行, 无法保存或清除凭证',
  'credential.errPersistFailed': '凭证配置写入磁盘失败, 请检查配置目录权限后重试',
  'credential.saveFailed': '保存凭证失败',
  'stats.title': 'Agent 协作战绩',
  'stats.promptChars': '提示词字符总量',
  'stats.promptEstimate': '≈ {n} token',
  'stats.tokenPerSecond': '{n} token/s',
  'stats.thinking': '模型思考总时长',
  'stats.outputTokens': '输出 TOKEN 总量',
  'stats.apiEffective': '有效 TOKEN 消耗量',
  'stats.avgOutputSpeed': '平均输出速度',
  'stats.colMetric': '指标名称',
  'stats.colValue': '指标数值',
  'stats.colNote': '备注',
  'stats.noteThinking': '步骤开始至首 TOKEN 输出',
  'stats.noteOutput': '官方 ai_output_tokens',
  'stats.noteApiEffective': '未命中输入 + 缓存读写 + 输出',
  'stats.noteAvgOutputSpeed': 'TOKEN 输出速度',
  'stats.cacheHitTokens': '缓存命中 TOKEN 总量',
  'stats.noteCacheHitTokens': '输入侧命中提示词缓存的 TOKEN',
  'cloud.sync': '同步',
  'cloud.syncing': '同步中…',
  'cloud.syncedAt': '同步时间',
  'cloud.never': '尚未同步',
  'cloud.failed': '同步失败',
  'cloud.errNoCredential': '同步失败: 读取槽未配置 OAuth 令牌',
  'cloud.errFailed': '同步失败: 网络或服务端异常',
  'cloud.errRejected': '同步失败: 读取槽凭证被服务端拒绝',
  'cloud.errTimeout': '同步失败: 请求超时, 请稍后重试',
  'cloud.errCredentialChanged': '同步结果已过期: 凭证已变更, 请重新同步',
  'logs.title': '上报记录',
  'logs.expand': '展开上报记录',
  'logs.collapse': '收起上报记录',
  'logs.empty': '暂无上报记录',
  'logs.loading': '加载上报记录中…',
  'logs.loadFailed': '加载上报记录失败',
  'logs.count': '条',
  'logs.countOne': '条',
  'logs.time': '时间',
  'logs.records': '条数',
  'logs.result': '结果',
  'logs.detail': '详情',
  'logs.success': '成功',
  'logs.failed': '失败',
  'logs.retried': '已重试',
  'logs.retry': '重试',
  'logs.retrying': '重试中…',
  'logs.attempts': '已尝试 {n} 次',
  'logs.batch': '批次 {id}',
  'logs.retries': '此前重试 {n} 次',
  'logs.errCredential': '凭证失效或权限不足',
  'logs.errNetwork': '网络或服务端异常',
  'logs.errResponse': '服务端响应异常, 已按结果未知自动重试',
  'logs.errResponseShape': '批量响应异常',
  'logs.errPayload': '上报被服务端拒绝(载荷或端点不被接受)',
  'logs.errRateLimit': '被 WakaTime 限流, 该批已回到队列等待自动重试',
  'logs.errUnknown': '其它错误',
  'status.rejectedShort': '上报被拒',
  'status.rejectedTitle': '心跳上报被服务端拒绝',
  'status.rejectedDetail': '原因: {reason}',
  'status.queuedDetail': '当前积压 {n} 条, 修好凭证后会自动续传',
  'logs.retryUnavailable': '该失败任务已不在待重试列表, 可能在其它进程或已被重试',
  'logs.retryBusy': '已放回队列, 但本轮推送正忙, 稍后会自动重试',
  'logs.retryFailed': '重试失败',
  'logs.legacyHint': '存在旧版数据, 点击迁移',
  'logs.legacyMigrating': '迁移中…',
  'logs.legacyDone': '旧版数据已迁移',
  'logs.legacyFailed': '迁移失败, 请稍后重试',
  'logs.action': '操作',
  'config.title': '配置',
  'config.open': '配置',
  'config.collapse': '收起配置',
  'config.enabled': '启用上报(关闭后新心跳直接丢弃)',
  'config.reportInterval': '上报间隔(秒)',
  'config.reportEnabled': '开启定时上报',
  'config.includeTokens': '上报 TOKEN 用量',
  'config.includePrompts': '上报提示词长度',
  'config.debug': '调试日志',
  'config.tableBorders': '显示表格边框',
  'config.digitGrouping': '数位分隔符',
  'config.digitGroupingThousand': '千位',
  'config.digitGroupingMyriad': '万位',
  'config.saving': '保存中…',
  'config.groupReporting': '上报',
  'config.groupSchedule': '定时上报',
  'config.groupPayload': '上报字段',
  'config.groupDisplay': '展示',
  'config.groupDiagnostics': '诊断',
  'config.saveFailed': '保存失败',
  'config.errReadonly': '配置只读: 配置文件结构版本高于本插件支持版本, 暂不可修改',
  'config.invalidValue': '取值不合法',
  'config.numberInvalid': '请输入不小于 1 的整数',
  'config.numberTooLarge': '不能超过 {max}',
  'action.refresh': '刷新',
  'state.loading': '加载中…',
  'state.loadFailed': '加载状态失败, 请稍后重试',
  'request.timeout': '请求超时, 请稍后重试',
}

export const en: WakatimeDict = {
  'tab.label': 'WakaTime',
  'status.configured': 'Both slots configured',
  'status.notConfigured': 'Credential setup incomplete',
  'status.reportingOff': 'Reporting is off',
  'status.loggedInAs': 'Logged in as {name}',
  'status.slotWrite': 'Write slot',
  'status.slotRead': 'Read slot',
  'status.slotMissing': 'Not configured',
  'status.slotConfigured': 'Configured',
  'status.sameAccountTitle': 'The two slots are not confirmed as the same account',
  'status.sameAccountDetail': 'The write slot and the read slot must belong to the same WakaTime user; saving either slot verifies it again',
  'status.sameAccountEnvDetail': 'A slot supplied by an environment variable cannot be verified in the UI; remove that variable, restart dsh and save the slot again to verify',
  'status.sameAccountCfgDetail': 'The write slot is provided by the official WakaTime config (read-only fallback), so same-account verification cannot run here; save that API key into the write slot to verify it',
  'status.dataReadOnlyTitle': 'Local data is read-only',
  'status.dataReadOnlyDetail': 'The data file uses a newer structure than this plugin supports, or cannot be read right now, so this run never writes to disk: stats and the pending queue are lost on exit. Check the data directory or upgrade the plugin, then restart',
  'status.readOnlyTitle': 'The config file is from a newer version, running read-only',
  'status.readOnlyDetail': 'The config file on disk uses a newer structure than this plugin supports. Writes to credentials and settings are disabled to protect it; use a plugin version that matches this config file, or back up the file manually before replacing it with a structure this plugin can read',
  'status.writeSlotMissingTitle': 'The read slot is ready, the write slot API key is still missing',
  'status.writeSlotMissingDetail': 'Heartbeat reporting needs a WakaTime API key in the write slot; create one at https://wakatime.com/settings/api-key and paste it there to resume. Queued heartbeats are kept',
  'status.sameAccountDifferentTitle': 'The two slots belong to different accounts, reporting is paused',
  'credential.title': 'Credentials',
  'credential.fromEnv': 'Provided by environment',
  'credential.fromWakatimeCfg': 'Provided by the official WakaTime config (read-only fallback)',
  'credential.save': 'Save',
  'credential.placeholderApiKey': 'Paste your WakaTime API key…',
  'credential.placeholderOauth': 'Paste your OAuth access token…',
  'credential.slotWrite': 'Write slot: API key (used to report heartbeats)',
  'credential.slotRead': 'Read slot: OAuth token (used for account and stats)',
  'credential.updatedAt': 'Updated at',
  'credential.replaced': 'Credential replaced',
  'credential.unchanged': 'Credential unchanged; nothing was saved',
  'credential.clear': 'Clear credentials',
  'credential.clearConfirm': 'Confirm clear?',
  'credential.clearFailed': 'Failed to clear the credentials, please retry',
  'credential.cleared': 'Credentials cleared; local stats are kept',
  'credential.clearedWithFallback': 'Saved credentials cleared; the write slot is still provided by the official WakaTime config',
  'credential.clearSkipped': 'These slots are supplied by environment variables and were not cleared',
  'credential.added': 'Credential saved',
  'credential.partial': 'The other slot is still empty, reporting stays paused',
  'credential.errEmpty': 'The credential must not be empty',
  'credential.errClientSecret': 'This is an OAuth client secret and cannot be used in either slot',
  'credential.errApiKeyFormat': 'Malformed API key: expected waka_ plus a 36 character UUID, 41 characters in total',
  'credential.errOauthFormat': 'Malformed OAuth token: it must start with waka_tok_ and be at least 20 characters long',
  'credential.errUnknownFormat': 'Unrecognized credential format',
  'credential.errWrongSlot': 'Wrong credential type for this slot: API key for the write slot, OAuth token for the read slot',
  'credential.errEnvLocked': 'This slot is supplied by an environment variable (WAKATIME_API_KEY or WAKATIME_OAUTH_TOKEN) and takes precedence over the saved credential; remove that variable and restart dsh',
  'credential.errReadScope': 'The OAuth token was rejected and cannot read the account or stats; make sure the whole token was copied',
  'credential.errWriteScope': 'The API key was rejected and cannot write heartbeats; make sure the whole key was copied',
  'credential.errNetwork': 'Network error while verifying the credential, please retry',
  'credential.errDifferentAccount': 'The two slots belong to different WakaTime users, so the save was rejected; to switch accounts, clear both slots first and then fill them in one by one',
  'credential.errConfigReadonly': 'The config file uses a newer structure than this plugin supports, running read-only: credentials cannot be saved or cleared',
  'credential.errPersistFailed': 'Failed to write the credential configuration to disk, please check the config directory permissions and retry',
  'credential.saveFailed': 'Failed to save the credential',
  'stats.title': 'Agent collaboration battle stats',
  'stats.promptChars': 'Prompt characters',
  'stats.promptEstimate': '≈ {n} token(s)',
  'stats.tokenPerSecond': '{n} token/s',
  'stats.thinking': 'Model thinking time',
  'stats.outputTokens': 'Output TOKEN total',
  'stats.apiEffective': 'Effective TOKEN usage',
  'stats.avgOutputSpeed': 'Average output speed',
  'stats.colMetric': 'Metric name',
  'stats.colValue': 'Metric value',
  'stats.colNote': 'Note',
  'stats.noteThinking': 'Step start to first TOKEN output',
  'stats.noteOutput': 'Official ai_output_tokens',
  'stats.noteApiEffective': 'Uncached input + cache read/write + output',
  'stats.noteAvgOutputSpeed': 'TOKEN output speed',
  'stats.cacheHitTokens': 'Cache hit TOKEN total',
  'stats.noteCacheHitTokens': 'Input TOKEN served from the prompt cache',
  'cloud.sync': 'Sync',
  'cloud.syncing': 'Syncing…',
  'cloud.syncedAt': 'Synced at',
  'cloud.never': 'Not synced yet',
  'cloud.failed': 'Sync failed',
  'cloud.errNoCredential': 'Sync failed: the read slot has no OAuth token',
  'cloud.errFailed': 'Sync failed: network or upstream error',
  'cloud.errRejected': 'Sync failed: the read slot credential was rejected',
  'cloud.errTimeout': 'Sync failed: request timed out, please retry',
  'cloud.errCredentialChanged': 'Sync result is stale: credentials changed, please sync again',
  'logs.title': 'Report log',
  'logs.expand': 'Expand report log',
  'logs.collapse': 'Collapse report log',
  'logs.empty': 'No report records yet',
  'logs.loading': 'Loading report log…',
  'logs.loadFailed': 'Failed to load report log',
  'logs.count': 'items',
  'logs.countOne': 'item',
  'logs.time': 'Time',
  'logs.records': 'Count',
  'logs.result': 'Result',
  'logs.detail': 'Detail',
  'logs.success': 'Success',
  'logs.failed': 'Failed',
  'logs.retried': 'Retried',
  'logs.retry': 'Retry',
  'logs.retrying': 'Retrying…',
  'logs.attempts': 'attempts: {n}',
  'logs.batch': 'batch {id}',
  'logs.retries': 'prior retries: {n}',
  'logs.errCredential': 'Credential rejected or lacking permission',
  'logs.errNetwork': 'Network or upstream error',
  'logs.errResponse': 'Unexpected server response; treated as unknown and retried automatically',
  'logs.errResponseShape': 'Unexpected bulk response',
  'logs.errPayload': 'Rejected by the server (payload or endpoint not accepted)',
  'logs.errRateLimit': 'Rate limited by WakaTime; this batch went back to the queue for an automatic retry',
  'logs.errUnknown': 'Other error',
  'status.rejectedShort': 'Push rejected',
  'status.rejectedTitle': 'The server rejected the heartbeat report',
  'status.rejectedDetail': 'Reason: {reason}',
  'status.queuedDetail': '{n} heartbeats are queued and will be pushed once the credential is fixed',
  'logs.retryUnavailable': 'That failed task is no longer pending, it may belong to another process or was already retried',
  'logs.retryBusy': 'Queued again, but the current push round is busy; it will be retried automatically',
  'logs.retryFailed': 'Retry failed',
  'logs.legacyHint': 'Legacy data found, click to migrate',
  'logs.legacyMigrating': 'Migrating…',
  'logs.legacyDone': 'Legacy data migrated',
  'logs.legacyFailed': 'Migration failed, please retry later',
  'logs.action': 'Action',
  'config.title': 'Configuration',
  'config.open': 'Configuration',
  'config.collapse': 'Hide configuration',
  'config.enabled': 'Enable reporting (new heartbeats are dropped when off)',
  'config.reportInterval': 'Report interval (seconds)',
  'config.reportEnabled': 'Enable scheduled reporting',
  'config.includeTokens': 'Report token usage',
  'config.includePrompts': 'Report prompt length',
  'config.debug': 'Debug logging',
  'config.tableBorders': 'Show table borders',
  'config.digitGrouping': 'Digit grouping',
  'config.digitGroupingThousand': 'Thousands',
  'config.digitGroupingMyriad': 'Ten thousands',
  'config.saving': 'Saving…',
  'config.groupReporting': 'Reporting',
  'config.groupSchedule': 'Scheduled reporting',
  'config.groupPayload': 'Payload',
  'config.groupDisplay': 'Display',
  'config.groupDiagnostics': 'Diagnostics',
  'config.saveFailed': 'Save failed',
  'config.errReadonly': 'Config is read-only: the config file structure is newer than this plugin supports',
  'config.invalidValue': 'Invalid value',
  'config.numberInvalid': 'Enter a whole number of at least 1',
  'config.numberTooLarge': 'Must not exceed {max}',
  'action.refresh': 'Refresh',
  'state.loading': 'Loading…',
  'state.loadFailed': 'Failed to load status, please retry',
  'request.timeout': 'Request timed out, please retry',
}
