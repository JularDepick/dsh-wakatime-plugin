/*
 * WakaTime 官方配置文件读取
 * 作者: JularDepick
 *
 * 写入槽未配置环境变量与插件凭证时, 回退读取 WakaTime 官方客户端的 `~/.wakatime.cfg`
 * 中 `[settings]` 段的 `api_key`, 让已安装 WakaTime 插件的用户无需重复填写 API Key.
 * 路径解析对齐 wakatime-cli: WAKATIME_HOME 优先, 其次用户主目录, 最后 XDG 配置目录;
 * 任一平台均通过 os.homedir() 与 path.join 拼接, 不硬编码平台分隔符.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { ENV_WAKATIME_HOME, ENV_XDG_CONFIG_HOME, WAKATIME_CFG_FILE_NAME, WAKATIME_CFG_SECTION, WAKATIME_XDG_CFG_FILE_NAME } from '../constants'

/* 单个候选文件的读取结果: 缺失与读失败要区分, 读失败不触发 XDG 回退 */
type CfgReadResult =
  | { kind: 'ok'; text: string }
  | { kind: 'missing' }
  | { kind: 'error' }

async function readCfgFile(path: string): Promise<CfgReadResult> {
  try {
    return { kind: 'ok', text: await readFile(path, 'utf8') }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'error' }
  }
}

/* 用户主目录不可用时退回进程工作目录, 与配置目录解析保持同一兜底口径 */
function homeDir(): string {
  return homedir() || process.cwd()
}

/* XDG 配置根目录: 仅接受绝对路径, 空串与相对路径视为未设置并回落 ~/.config */
function xdgConfigHome(home: string): string {
  const fromEnv = process.env[ENV_XDG_CONFIG_HOME]?.trim()
  return fromEnv && isAbsolute(fromEnv) ? fromEnv : join(home, '.config')
}

/* 按官方优先级选出主配置文件并读出文本; 缺失或读取失败统一返回 null */
async function readMainCfgText(): Promise<string | null> {
  const customHome = process.env[ENV_WAKATIME_HOME]?.trim()
  if (customHome) {
    const result = await readCfgFile(join(customHome, WAKATIME_CFG_FILE_NAME))
    return result.kind === 'ok' ? result.text : null
  }
  const home = homeDir()
  const legacy = await readCfgFile(join(home, WAKATIME_CFG_FILE_NAME))
  /* ~/.wakatime.cfg 存在但读不出时不回退 XDG, 避免把权限问题误当成"未配置" */
  if (legacy.kind !== 'missing') return legacy.kind === 'ok' ? legacy.text : null
  const xdg = await readCfgFile(join(xdgConfigHome(home), 'wakatime', WAKATIME_XDG_CFG_FILE_NAME))
  return xdg.kind === 'ok' ? xdg.text : null
}

/* 解析配置文件文本中的 [settings] api_key:
   INI 的节名与键名按不区分大小写匹配, 忽略空行与 # / ; 注释行, 重复键取最后一个 */
export function parseWakatimeCfgApiKey(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  let section = ''
  let apiKey: string | null = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line)
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase()
      continue
    }
    if (section !== WAKATIME_CFG_SECTION) continue
    const equalIndex = line.indexOf('=')
    const colonIndex = line.indexOf(':')
    let separator = -1
    if (equalIndex >= 0 && colonIndex >= 0) separator = Math.min(equalIndex, colonIndex)
    else separator = Math.max(equalIndex, colonIndex)
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    if (key !== 'api_key') continue
    let value = line.slice(separator + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1).trim()
    }
    apiKey = value || null
  }
  return apiKey
}

/* 读取官方配置文件中的 API Key; 文件不存在、不可读或未配置该键时返回 null */
export async function readWakatimeCfgApiKey(): Promise<string | null> {
  const text = await readMainCfgText()
  if (text === null) return null
  return parseWakatimeCfgApiKey(text)
}
