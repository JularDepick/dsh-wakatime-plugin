/*
 * 插件配置定义与校验
 * 作者: JularDepick
 *
 * 凭证不在此配置中,统一经配置管理模块读写(明文不入配置 schema);
 * 这里只承载可公开的运行参数。schema 提供默认值。
 */

import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_REPORT_INTERVAL_SECONDS, REPORT_INTERVAL_MAX_SECONDS } from './constants'

/* 数位分隔符:千位(每 3 位一组)/ 万位(每 4 位一组),两者都用英文逗号分隔 */
export type DigitGrouping = 'thousand' | 'myriad'

/* 配置项:用户可在 cordis.yml 的 config 中覆盖,schema 提供默认值 */
export interface Config {
  /* 上报总开关:关闭时新心跳直接丢弃, 且 reportEnabled/reportInterval/includeTokens/includePrompts 均不生效(值保留) */
  enabled: boolean
  /* 界面语言:只接受 zh-CN / en-US(host 工具文案;Web UI 语言跟随 dsh web);
     写成别的值会让翻译加载失败并静默回退中文, 故在 schema 里就限定取值 */
  locale: 'zh-CN' | 'en-US'
  /* 主定时上报间隔(秒):仅在 enabled 与 reportEnabled 都开启时生效;
     启动加载时上报一次,之后按此间隔循环; 另有固定 OFFLINE_FLUSH_INTERVAL_MS(30 秒)的补推轮, 不受该值约束 */
  reportInterval: number
  /* 是否开启定时上报: 依赖 enabled; 仅控制自动推送轮(启动/定时/补推),
     关闭时心跳留在待发送队列, 手动重试仍可用, 重新开启后继续推送 */
  reportEnabled: boolean
  /* 是否上报 Token 用量: 依赖 enabled, 不依赖 reportEnabled; 仅作用于之后新入队的心跳, 已入队/失败任务沿用入队时载荷 */
  includeTokens: boolean
  /* 是否上报提示词长度: 依赖 enabled, 不依赖 reportEnabled; 仅作用于之后新入队的心跳, 已入队/失败任务沿用入队时载荷 */
  includePrompts: boolean
  /* 调试日志开关: 与上报独立 */
  debug: boolean
  /* 战绩表是否显示表格边框: 纯展示项, 与上报独立 */
  tableBorders: boolean
  /* 数位分隔符: 千位(thousand)/ 万位(myriad), 纯展示项, 与上报独立 */
  digitGrouping: DigitGrouping
}

/* Schemastery 校验器:默认值写入 schema,无效配置在加载期响亮失败 */
export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  locale: Schema.union([Schema.const('zh-CN'), Schema.const('en-US')]).default('zh-CN'),
  reportInterval: Schema.natural().min(1).max(REPORT_INTERVAL_MAX_SECONDS).default(DEFAULT_REPORT_INTERVAL_SECONDS),
  reportEnabled: Schema.boolean().default(true),
  includeTokens: Schema.boolean().default(true),
  includePrompts: Schema.boolean().default(true),
  debug: Schema.boolean().default(false),
  tableBorders: Schema.boolean().default(true),
  digitGrouping: Schema.union([Schema.const('thousand'), Schema.const('myriad')]).default('thousand'),
})
