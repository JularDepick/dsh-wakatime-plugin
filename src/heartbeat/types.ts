/*
 * 心跳上报模块类型定义
 * 作者: JularDepick
 *
 * 字段名直接对齐 WakaTime Heartbeat API(snake_case)。
 */

/* 心跳分类:与 WakaTime category 枚举对齐 */
export type HeartbeatCategory = 'coding' | 'debugging' | 'researching' | 'ai coding' | 'learning'

/* 心跳实体类型 */
export type HeartbeatEntityType = 'file' | 'app' | 'domain' | 'url'

/* 单条心跳数据(WakaTime Heartbeat API 字段) */
export interface Heartbeat {
  /* 必填:会话标识或文件路径 */
  entity: string
  type: HeartbeatEntityType
  /* UNIX 时间戳(秒) */
  time: number
  category?: HeartbeatCategory
  project?: string
  branch?: string
  /* AI Agent 专属字段 */
  ai_input_tokens?: number
  ai_output_tokens?: number
  ai_prompt_length?: number
  ai_line_changes?: number
  ai_session?: string
  /* 缓存命中 TOKEN(输入侧命中提示词缓存的量):官方心跳文档字段表未列出该键,
     但服务端存在同名列(Summaries 与 Stats 均暴露 ai_cached_input_tokens),
     故按官方统计字段名上报;官方计费输入 = 未命中输入 + 缓存读 + 缓存写 */
  ai_cached_input_tokens?: number
  /* 本机机器名:官方 POST 字段表未列出该键, 服务端会忽略(响应里的 machine_name_id 由它自己归类),
     保留发送仅为兼容历史载荷; 真正影响 Editor/OS 归类的是下面的 user_agent */
  machine_name?: string
  /* 官方 CLI 每次心跳都会带的编辑器标识(WakaTime 据此解析 Editor 与 OS) */
  user_agent?: string
  /* 可选字段 */
  language?: string
  lines?: number
  is_write?: boolean
}

/* 待发送队列条目:心跳本体、入队时刻(Unix 毫秒)与已尝试次数;
   retryAt/unknownAt 记录结果未知后的最早重发时刻与最近未知时刻, 随队列落盘以便重启后继续退避;
   sendCount 记录实际发送次数(含结果未知/响应异常的重发), 用于界面展示真实的此前重试次数 */
export interface PendingHeartbeatEntry {
  heartbeat: Heartbeat
  enqueuedAt: number
  attempts: number
  /* 最早可重发时刻(Unix 毫秒); 缺省或已到期表示可立即发送 */
  retryAt?: number
  /* 最近一次结果未知的时刻(Unix 毫秒) */
  unknownAt?: number
  /* 已实际发送的次数(缺省视为 0); 每次进入请求递增, 随条目持久化 */
  sendCount?: number
  /* 手动重试重置预算的时刻(Unix 毫秒): 合并时较新的一侧决定 attempts/retryAt/unknownAt, 防止旧基线把重置恢复 */
  resetAt?: number
  /* 来源: shared 表示从共享磁盘队列恢复/吸收的条目, 运行中数据文件变为高版本只读时冻结不再发送; 本进程新产生的心跳不带该标记 */
  origin?: 'shared'
}

/* 推送失败任务:尝试次数耗尽后移出队列并持久化,可由用户在 Web 上报记录里手动重试 */
export interface FailedPushTask {
  /* 任务标识:上报记录行与手动重试入口据此关联 */
  id: string
  heartbeat: Heartbeat
  attempts: number
  enqueuedAt: number
  failedAt: number
}

/* 上报记录的稳定错误分类: 供界面按类别本地化, 不依赖错误原文或响应摘要中的任意文本 */
export type ReportErrorKind = 'credential' | 'rateLimit' | 'network' | 'response' | 'responseShape' | 'payload' | 'unknown'

/* 上报记录条目:batch 为一次批量上报的结果,task 为重试耗尽的单条任务 */
export interface ReportEntry {
  id: string
  /* 记录时刻(Unix 毫秒) */
  time: number
  kind: 'batch' | 'task'
  /* 本次涉及的心跳条数(batch 为批量条数,task 恒为 1) */
  count: number
  ok: boolean
  /* 失败行状态机:failed 待用户处理,retried 已被用户手动重试过 */
  state?: 'failed' | 'retried'
  error?: string
  /* 上报内容摘要(心跳类别计数与项目/分支):详情列在失败原因之后展示 */
  detail?: string
  /* 失败行对应的失败任务 id(仅 task 行,供前端渲染重试入口) */
  taskId?: string
  /* 本次上报请求的唯一批次标识(便于与 WakaTime 侧记录对照) */
  batchId?: string
  /* 发送时该批条目已实际发送过的次数(0 表示首次发送), 即此前重试次数 */
  retryCount?: number
  /* 稳定错误分类(旧记录可能没有, 界面回退到错误原文匹配) */
  errorKind?: ReportErrorKind
}

/* 待发送心跳状态:队列 + 失败任务 + 上报记录(落盘用,重启后继续推送) */
export interface PendingHeartbeatState {
  queue: PendingHeartbeatEntry[]
  failed: FailedPushTask[]
  report: ReportEntry[]
}

/* 推送运行态: 供状态接口与工具面展示(不落盘) */
export interface TransmissionStatus {
  /* 待发送条数(含在途批次) */
  queued: number
  /* 失败任务条数 */
  failed: number
  /* 最近一次推送成功的时刻(Unix 毫秒), 从未成功为 null */
  lastSuccessAt: number | null
  /* 凭证被服务端拒绝时的原因, 时刻与稳定错误类别, 当前未被拒为 null */
  rejected: { message: string; at: number; kind: ReportErrorKind } | null
}

/* 入队可选的发送时机控制: notBefore 用于同会话聚合窗口, 让聚合中的心跳先落队持久化但到期前不发送 */
export interface HeartbeatEnqueueOptions {
  /* 最早可发送时刻(Unix 毫秒); 缺省表示立即可发 */
  notBefore?: number
}

/* 心跳引擎对外能力 */
export interface HeartbeatEngine {
  /* 入队一条心跳(追加到待发送队列尾部,不立即发送;notBefore 可延后到期发送) */
  enqueue(heartbeat: Heartbeat, options?: HeartbeatEnqueueOptions): void
  /* 推送一轮:取队首一批发送,成功出队、可重试失败回队尾、失败耗尽进失败列表;
     返回是否真的发起了一轮(重入保护或队列为空时返回 false, 供调用方区分"已投递"与"没动") */
  push(): Promise<boolean>
  /* 手动重试一条失败任务:移回队列尾并重置尝试次数;返回是否找到该任务 */
  retryFailedTask(id: string): boolean
  /* 等待在途推送结束(无在途时立即返回): 手动重试要确保真的推进了一轮;
     返回结算后是否真的空闲(达到轮次上限仍有在途时为 false) */
  whenIdle(): Promise<boolean>
  /* 载入待发送状态并与当前队列合并(启动时用;不丢弃启动瞬间已入队的心跳) */
  restorePending(state: PendingHeartbeatState): void
  /* 当前待发送状态快照(供落盘) */
  pendingState(): PendingHeartbeatState
  /* 上报记录(时间最近优先由前端处理) */
  reportLog(): readonly ReportEntry[]
  /* 推送运行态: 积压, 失败数, 最近成功时刻, 凭证是否被拒 */
  transmissionStatus(): TransmissionStatus
  /* 清空"凭证被拒"运行态: 凭证刚被保存或清除时调用, 避免队列为空时旧告警长期挂着 */
  resetTransmissionState(): void
}
