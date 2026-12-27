/*
 * 全局常量与设计细节
 * 作者: JularDepick
 *
 * 可个性化修改但不影响插件核心功能的参数统一隔离在本文件,
 * 便于开发者知悉和维护,详情同步登记于项目信息文档的设计细节段。
 */

/* 翻译文件相关 */
export const DEFAULT_LANGUAGE = 'zh-CN'
export const FALLBACK_LANGUAGE = 'zh-CN'
/* 支持的界面语言(host 工具文案): 与 src/translation 下的 xx-YY.ini 一一对应,
   同时作为 cordis schema 与持久化设置的取值白名单 */
export const SUPPORTED_LANGUAGES = ['zh-CN', 'en-US'] as const

/* 凭证与配置存放位置(dsh home 的 plugins 下) */
export const CONFIG_DIR_NAME = 'wakatime'
export const CONFIG_FILE_NAME = 'config.json'

/* 本地数据文件(与配置文件同目录):全插件一份数据(战绩累计、云端快照、
   待发送队列、失败任务与上报记录),与凭证无关 */
/* 数据文件名沿用历史名称(buckets.json), 避免 0.3.0 与 0.4.0 并存时各写一份文件导致数据分裂 */
export const BUCKET_FILE_NAME = 'buckets.json'
/* 数据文件结构版本: 0.3.0 为 2(分凭证数据桶), 0.4.0 起为 3(单份本地数据) */
export const STORE_FILE_VERSION = 3
/* 配置文件结构版本: 0.3.0 及更早无该字段, 0.4.0 至 0.4.x 为 3(单份 OAuth 令牌),
   0.5.0 起为 4(双槽凭证: 写入槽 API Key + 读取槽 OAuth 令牌) */
export const CONFIG_FILE_VERSION = 4
/* 统计变更触发落盘的防抖窗口(毫秒):避免高频统计变更频繁写盘 */
export const BUCKET_SAVE_DEBOUNCE_MS = 2000
/* 落盘失败后的重排间隔(毫秒):首次失败后按此值起跳, 每次失败翻倍至上限, 成功落盘即复位.
   不加这一层时, 安静期只有下一次数据变更才会重试, 期间进程被杀就丢掉内存里的增量 */
export const PERSIST_RETRY_BASE_MS = 5_000
export const PERSIST_RETRY_MAX_MS = 60_000
/* 跨进程互斥:锁文件名与等待参数(同一数据目录可能被多个 dsh profile 进程同时写入) */
export const BUCKET_LOCK_FILE_NAME = 'buckets.lock'
export const CONFIG_LOCK_FILE_NAME = 'config.lock'
/* 锁文件超过该时长视为陈旧锁(持有进程异常退出) */
export const STORAGE_LOCK_TTL_MS = 10_000
/* 抢锁重试次数与退避基数(按次数线性递增).
   持锁方要读整份数据文件、合并再整份写回, 队列满时可达数 MB,
   重试预算太短会让另一进程的落盘直接失败(只留一条告警), 故留出秒级余量 */
export const STORAGE_LOCK_RETRIES = 10
export const STORAGE_LOCK_BACKOFF_MS = 50
/* 持锁期间的续期间隔(毫秒): 刷新锁文件时间戳,避免长事务被其它进程判为陈旧锁 */
export const STORAGE_LOCK_RENEW_MS = 2_000
/* 原子写残留的临时文件多久后视为可清理(进程被杀会留下 <文件名>.<pid>.<时间戳>.<随机>.tmp,
   启动时按龄清理; 时限要远大于一次写入耗时, 避免误删其它进程正在写的临时文件) */
export const STALE_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000
/* 展示用模糊凭证:保留首尾各该字符数,其余以 * 代替(明文绝不出后端) */
export const KEY_MASK_EDGE_CHARS = 8
/* 打码中间段固定星号个数(不按实际隐藏位数展开, 避免长度泄露与视觉噪音) */
export const KEY_MASK_STARS = 8
/* 待发送队列上限:超过即触发相邻两条合并压缩(保留较早那条 + AI 计数相加) */
export const PENDING_QUEUE_LIMIT = 5000
/* 失败任务列表上限与上报记录保留条数 */
export const FAILED_TASK_LIMIT = 500
/* 推送队列:积压达到该条数后按 积压 ÷ 该除数 合并成一次批量上报(不超过 bulk 上限) */
export const PUSH_BATCH_THRESHOLD = 20
export const PUSH_BATCH_DIVISOR = 10
/* 单条推送任务的最大尝试次数(含首次),耗尽后进入失败列表等待用户手动重试 */
export const PUSH_TASK_MAX_ATTEMPTS = 3
/* 连续可重试失败(5xx/网络/响应形状异常)达到该轮数即熔断: 长时间外部故障时,
   3 次尝试预算会在十几分钟内把整条积压烧进失败列表, 再按上限丢弃, 心跳永久丢失.
   熔断期间心跳只留在队列不消耗尝试次数, 冷却到期后自动恢复 */
export const PUSH_FAILURE_BREAKER_THRESHOLD = 10
/* 熔断冷却时长(毫秒): 到期后放一轮探测, 成功即复位 */
export const PUSH_FAILURE_BREAKER_COOLDOWN_MS = 300_000
/* 单轮推送内最多连续发送的批次数量: 积压高时把排水量抬到与生成速率同量级,
   避免长 PTC 会话持续压住队列上限(每批仍受 bulk 条数上限约束) */
export const PUSH_DRAIN_ROUNDS = 4
/* 旧版独立快照文件名(仅供一次性迁移读取) */
export const LEGACY_STATS_FILE_NAME = 'stats.json'
export const LEGACY_HEARTBEAT_FILE_NAME = 'heartbeats.json'

/* 项目与分支采样:Git 标记名、向上查找的最大层数、分支缓存时长(毫秒) */
export const GIT_DIR_NAME = '.git'
export const GIT_ROOT_MAX_DEPTH = 64
export const BRANCH_CACHE_TTL_MS = 5000
/* 未命中仓库的负缓存时长(毫秒): 命中仓库可永久缓存, 未命中必须是短缓存,
   否则会话目录之后 git init 也会被一直当成非仓库(项目名退化为目录名) */
export const PROJECT_MISS_CACHE_TTL_MS = 60_000

/* WakaTime REST API */
export const WAKATIME_API_BASE = 'https://wakatime.com/api/v1'
export const HEARTBEATS_PATH = '/users/current/heartbeats'
export const HEARTBEATS_BULK_PATH = '/users/current/heartbeats.bulk'
/* 账号资料接口(读取面) */
export const USER_INFO_PATH = '/users/current'
export const SUMMARIES_PATH = '/users/current/summaries'

/* WakaTime 匿名账号的 display_name 占位值(未设置用户名与姓名时由服务端返回),
   官方 /users/current 的 username 与 full_name 均可为 null,故展示账号名时需要剔除该占位 */
export const ANONYMOUS_DISPLAY_NAME = 'Anonymous User'

/* 凭证前缀(用于自动识别类型, 无需用户选择):
   API Key 形如 waka_ 加 UUID(共 41 字符),
   OAuth 访问令牌形如 waka_tok_ 加随机串,
   OAuth 应用密钥形如 waka_sec_ 加随机串(属客户端密钥, 不能当凭证使用) */
export const CREDENTIAL_PREFIX_API_KEY = 'waka_'
export const CREDENTIAL_PREFIX_OAUTH = 'waka_tok_'
export const CREDENTIAL_PREFIX_SECRET = 'waka_sec_'
/* 可作为凭证接受的最短长度(前缀之外仍需足够长度) */
export const CREDENTIAL_MIN_LENGTH = 20
/* 凭证长度上限: OAuth 令牌实际远短于此, 设上限只为拦住误粘贴的超长文本 */
export const CREDENTIAL_MAX_LENGTH = 4096

/* API Key 的精确长度: waka_ 加 36 位 UUID 共 41 字符(官方固定形态, 长度不符即格式错误) */
export const API_KEY_LENGTH = 41
/* API Key 的完整形态: waka_ 加标准 UUID(8-4-4-4-12 十六进制).
   只校验长度会把 41 位乱码当合法密钥放过, 服务端再以 401 拒绝, 用户只看到"密钥被拒"而看不到"粘错了" */
export const API_KEY_PATTERN = /^waka_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/* 双槽凭证(0.5.0 起): 写入槽负责心跳上报(API Key, Basic 认证),
   读取槽负责账号资料与云端战绩(个人 OAuth 访问令牌, Bearer 认证).
   官方把 API Key 限定为写入专用, 个人 OAuth 令牌限定为读取专用, 故两槽各取所长 */
export const CREDENTIAL_SLOTS = ['write', 'read'] as const

/* 官网获取页(界面在每个输入框下方只写一行, 便于用户直达) */
export const API_KEY_PAGE_URL = 'https://wakatime.com/settings/api-key'
export const OAUTH_TOKEN_PAGE_URL = 'https://wakatime.com/oauth'

/* 同账号判定(两槽必须指向同一个 WakaTime 用户):
   写入槽的响应体与读取面都不带用户标识, 只能走一次往返取证:
   用写入槽写一条带唯一 entity 的探测心跳 -> 用读取槽回读是否可见 -> 用写入槽删除它.
   回读命中即为同一账号, 读得到但没有这条即为不同账号, 读写不可用则为未知 */
export const SAME_ACCOUNT_PROBE_ENTITY_PREFIX = 'dsh-wakatime-slot-probe'
/* 回读重试次数与退避: 服务端入库可能略滞后于 202 响应 */
export const SAME_ACCOUNT_READ_RETRIES = 3
export const SAME_ACCOUNT_READ_BACKOFF_MS = 800
/* 判定"不同账号"前的最后一次确认等待: 入库滞后到第一轮全部落空时, 再等这一下才下结论 */
export const SAME_ACCOUNT_CONFIRM_DELAY_MS = 1500
/* 取证总预算(毫秒): 整段(写入 + 多轮回读 + 清理)超过即按未知处理,
   避免慢响应把一次保存请求挂到数分钟 */
/* 探测心跳清理阶段的独立上限(不共用取证总预算, 但也不允许无限挂住) */
export const SAME_ACCOUNT_CLEANUP_BUDGET_MS = 45_000
export const SAME_ACCOUNT_TOTAL_BUDGET_MS = 20000
/* 单日回读条数达到该值时视为列表可能被截断/分页: 未命中一律按未知处理, 不判不同账号 */
export const SAME_ACCOUNT_LIST_TRUNCATE_HINT = 100
/* 回读候选日期的偏移(以本机日为 0, 前后各两天)与顺序: 官方按账号时区自然日划分,
   全球时区偏移最多相差 26 小时, 只查本机日或只覆盖 ±1 天在跨零点写入时会命中不到 */
export const SAME_ACCOUNT_DATE_OFFSETS = [0, -1, 1, -2, 2] as const

/* 云端同步:已配置凭证时拉取 summaries 的 AI 聚合(最近 7 天) */
export const CLOUD_SUMMARY_RANGE = 'last_7_days'
/* 云端同步结果缓存时长(毫秒):窗口内重复请求(切换标签页、刷新页面)直接复用,
   不重复请求 WakaTime;缓存按凭证归属,换凭证自动失效 */
export const SYNC_CACHE_TTL_MS = 5 * 60 * 1000

/* 定时上报 */
/* 上报周期默认值(秒):启动加载时上报一次,之后按此间隔循环批量上报 */
export const DEFAULT_REPORT_INTERVAL_SECONDS = 60
/* 上报周期上限(秒):setInterval 的毫秒延时超过 2^31-1 会被 Node 当成 1ms,
   届时上报轮会变成每毫秒一次, 因此写入通道必须卡住上限(1 小时) */
export const REPORT_INTERVAL_MAX_SECONDS = 3600
/* 批量上报单次上限(与 WakaTime bulk 接口约束对齐) */
export const BULK_HEARTBEAT_LIMIT = 25
export const RETRY_MAX_RETRIES = 5
export const RETRY_BASE_DELAY_MS = 1000
export const RETRY_MAX_DELAY_MS = 30000
export const RETRY_BACKOFF_MULTIPLIER = 2
/* 单次请求超时(毫秒;超时按网络失败进入重试,避免挂起阻塞上报循环) */
export const REQUEST_TIMEOUT_MS = 30000
/* 云端同步的重试次数:同步是交互路径(界面按钮与凭证变更后的自动重同步),
   服务端持续 5xx 时不该把界面挂到数分钟, 失败交给缓存与手动刷新兜底 */
export const SYNC_MAX_RETRIES = 1
/* 心跳上报不在 HTTP 层内部重试: 单次请求内重发与队列下一轮重发叠加会放大重复心跳,
   网络/5xx/超时统一由队列层按结果是否未知分别处理 (结果未知延迟重发) */
export const HEARTBEAT_MAX_RETRIES = 0
/* 结果未知重试的基础等待与上限(毫秒): 超时、响应丢失、5xx 这类无法确认服务端是否已收货的失败,
   按连续未知次数指数退避后再重发; 等待时刻随条目持久化, 进程被杀后重启也不会无条件立即重发 */
export const UNKNOWN_RESULT_RETRY_BASE_MS = 30_000
export const UNKNOWN_RESULT_RETRY_MAX_MS = 300_000
/* 批量响应形状异常的原始响应摘要截断长度与异常重试退避(毫秒) */
export const BULK_RESPONSE_SUMMARY_LIMIT = 240
export const BULK_RESPONSE_RETRY_DELAY_MS = 30_000
/* 账号名解析失败的负缓存时长(毫秒):避免每次状态查询都外呼注定失败的资料接口 */
export const USER_PROFILE_FAILURE_TTL_MS = 3_600_000
/* 状态查询里账号名解析的超时(毫秒):离线时不能把界面卡在 30 秒的请求超时上 */
export const USER_PROFILE_STATUS_TIMEOUT_MS = 3_000
/* 补报周期(毫秒):单队列多挂一个更高频的推送轮, 不受 reportInterval 约束(README 与配置注释需同步说明) */
export const OFFLINE_FLUSH_INTERVAL_MS = 30000
/* 上报记录日志保留条数(调试级,Web 展示) */
export const REPORT_LOG_LIMIT = 50
/* 同会话心跳窗口(毫秒): 采集面把同一会话窗口内的多条 assistant/message 的 Token 与提示词增量
   聚合为一条 AI 心跳, 队列层也用同一窗口对同身份 (entity/type/category/project/branch) 的条目做跨秒归并,
   窗口内保留时间较早的心跳并累加计数. 取 120 秒对齐官方“同一文件未变化时至少间隔 2 分钟”的建议,
   并与 wakatime-cli 实测同会话 app 心跳在数秒到数十秒后被判重复的现象保持安全间隔 */
export const HEARTBEAT_WINDOW_MS = 120_000
/* 事件去重持久化上限: 每个会话记录已处理过的最大 event.seq(随数据文件落盘), 会话表按最近活跃序保留最近这些会话 */
export const EVENT_DEDUPE_SESSION_LIMIT = 512

/* 数位分隔符的每组位数:千位 3 位一组,万位 4 位一组,统一插入英文逗号 */
export const DIGIT_GROUP_SIZES = { thousand: 3, myriad: 4 } as const

/* 心跳类别(对齐 WakaTime category 语义) */
export const HEARTBEAT_CATEGORY_AI = 'ai coding'
export const HEARTBEAT_CATEGORY_TOOL = 'debugging'

/* AI 会话标识直接使用真实 DSH 会话 id: 同一会话跨重启稳定, 不同会话不再归并到同一个 ai_session */

/* 提示词 Token 估算系数:字符数 ÷ 系数 ≈ Token 数(无官方 tokenizer 时的近似口径) */
export const PROMPT_TOKEN_ESTIMATE_DIVISOR = 1.5

/* 会话采集:进行中的步骤计时缓存上限与被中断步骤的保留时长.
   超限先按龄淘汰(超过保留时长仍无结算的步骤视为已中断), 再按上限淘汰最旧的 */
export const STEP_TIMING_LIMIT = 512
export const STEP_TIMING_MAX_AGE_MS = 30 * 60 * 1000

/* 战绩会话表上限: 长驻宿主下会话只增不删会让累计量遍历线性变慢,
   超限时把最旧的会话并入保留量(计数不丢)再移除 */
export const SESSION_STATS_LIMIT = 512

/* Web UI 路由路径(挂在 dsh host webserver 上,仅 web profile 存在) */
export const WEB_STATUS_PATH = '/api/wakatime/status'
export const WEB_CONFIG_PATH = '/api/wakatime/config'
/* 凭证: 保存(覆盖) 与 清除, 以及失败任务重试 */
export const WEB_CREDENTIAL_PATH = '/api/wakatime/credential'
export const WEB_LOGS_PATH = '/api/wakatime/logs'
export const WEB_SYNC_PATH = '/api/wakatime/sync'
export const WEB_CREDENTIAL_CLEAR_PATH = '/api/wakatime/credential/clear'
/* 手动重试一条失败推送任务 */
export const WEB_RETRY_PATH = '/api/wakatime/retry'
/* 手动迁移旧版(0.3.0)数据: 界面上的红字提示点击后触发 */
export const WEB_MIGRATE_PATH = '/api/wakatime/migrate'

/* WakaTime 官方客户端配置文件(写入槽 API Key 的回退来源): 主目录与 WAKATIME_HOME 用带点的旧名, XDG 目录用无点新名 */
export const WAKATIME_CFG_FILE_NAME = '.wakatime.cfg'
export const WAKATIME_XDG_CFG_FILE_NAME = 'wakatime.cfg'
export const WAKATIME_CFG_SECTION = 'settings'

/* 环境变量 */
/* 读取槽 OAuth 访问令牌环境变量(优先于配置文件) */
export const ENV_OAUTH_TOKEN = 'WAKATIME_OAUTH_TOKEN'
/* 写入槽 API Key 环境变量(优先于配置文件; 与令牌一样不落盘) */
export const ENV_API_KEY = 'WAKATIME_API_KEY'
/* WakaTime 官方配置文件目录覆盖项 */
export const ENV_WAKATIME_HOME = 'WAKATIME_HOME'
/* XDG 配置根目录(官方配置文件的次级候选位置) */
export const ENV_XDG_CONFIG_HOME = 'XDG_CONFIG_HOME'
export const ENV_DEBUG = 'WAKATIME_DEBUG'
/* 覆盖凭证配置目录(测试与自托管场景使用) */
export const ENV_CONFIG_DIR = 'WAKATIME_CONFIG_DIR'
/* 多 profile 共享队列的发送所有权租约: 同一数据目录同一时刻只有一个进程推送;
   租约文件与配置/数据同目录, TTL 大于一次长请求与续期抖动, 续期间隔留出充足余量 */
export const DELIVERY_LEASE_FILE_NAME = 'delivery.json'
export const DELIVERY_LOCK_FILE_NAME = 'delivery.lock'
export const DELIVERY_LEASE_TTL_MS = 60_000
export const DELIVERY_LEASE_RENEW_MS = 10_000
/* 已送达或被窗口归并掉的旧键墓碑保留时长(毫秒): 覆盖其它 profile 进程的陈旧内存视图,
   过期后自动清理, 避免长期占用数据文件 */
export const RETIRED_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000
/* dsh home 覆盖项(默认 home 推导用,与 dsh 本体的 DSH_HOME 对齐) */
export const ENV_DSH_HOME = 'DSH_HOME'

/* 凭证被拒(401/403)时上报记录的节流间隔(毫秒): 凭证持续失效期间每轮推送都会命中,
   不节流会把上报记录上限挤满 */
export const CREDENTIAL_REJECT_LOG_INTERVAL_MS = 300_000
/* 等待在途推送结算的最大轮数:持续有在途推送时不再无限等待,避免手动重试接口被挂住 */
export const IDLE_WAIT_MAX_ROUNDS = 3
/* 等待在途推送结算的总时长上限(毫秒): 只限轮次时, 连续推送期间手动重试请求要挂到数分钟 */
export const IDLE_WAIT_TIMEOUT_MS = 5_000
/* 项目与分支检测的缓存条目上限: 长驻宿主下会话目录会持续累积, 超限按插入序淘汰最旧的 */
export const PROJECT_CACHE_LIMIT = 256
/* 手动同步(强制刷新)的自定请求头:强制刷新会驱动 host 向 WakaTime 外呼,
   无 Origin 的子资源请求(如 <img>)带不上自定头,故用它拦住跨站触发 */
export const SYNC_FORCE_HEADER = 'x-dsh-wakatime-force'
/* 同步接口要求客户端标识头: 跨站 <img>/<script> 不带 Origin 也带不了自定义头,
   要求它能把这类"无来源"的副作用请求挡在预检阶段 */
export const SYNC_CLIENT_HEADER = 'x-dsh-wakatime-client'
