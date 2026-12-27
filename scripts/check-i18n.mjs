/*
 * i18n 键集与文档一致性校验
 * 作者: JularDepick
 *
 * 任一检查不通过即以非零码退出:
 * 1. 三份 ini 的 [translation] 键集一致, 无重复键/空值;
 * 2. .example_zh-CN.ini 与 zh-CN.ini 逐字节一致;
 * 3. [meta] 的 for 等于 package.json 版本, lang 与文件名匹配, endtime 为真实时间且三份一致、不过期;
 * 4. 中英值的 {占位符} 多重集(名称与出现次数)一致, 且模板占位符与代码里的 .replace 替换点互相覆盖;
 * 5. 浏览器字典 zh/en 与 WakatimeKey 联合三方一致, 无空值;
 * 6. 遍历 src 下所有 .ts/.tsx 里的 translate('...') 与 t('...'), 与 ini/字典做双向差集(缺失与死键都要报);
 * 7. 动态键(非完整字符串字面量, 含字面量拼接与模板插值)一律报错, 否则字面量扫描会静默失效;
 * 8. src/translation 下每份语言 ini 都必须出现在 tsdown 的复制清单与运行白名单里;
 * 9. 两版 README 的版本徽章与兼容范围字面量必须与 package.json 一致.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const problems = []

function parseIni(text, file, section) {
  const entries = new Map()
  const meta = new Map()
  let current = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    const head = line.match(/^\[([^\]]+)\]$/)
    if (head) {
      current = head[1]
      if (current !== 'meta' && current !== 'translation') problems.push(file + ': unknown section [' + current + ']')
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0) {
      problems.push(file + ': malformed line without "=": ' + line)
      continue
    }
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (current === 'meta') {
      if (meta.has(key)) problems.push(file + ': duplicate meta key ' + key)
      meta.set(key, value)
      continue
    }
    if (current !== section) continue
    if (entries.has(key)) problems.push(file + ': duplicate key ' + key)
    if (value === '') problems.push(file + ': empty value for ' + key)
    entries.set(key, value)
  }
  return { entries, meta }
}

function diffKeys(a, b, labelA, labelB) {
  const left = a instanceof Map ? a.keys() : a
  const right = b instanceof Map ? b.keys() : b
  for (const key of left) if (!b.has(key)) problems.push(labelA + ' has ' + key + ', ' + labelB + ' does not')
  for (const key of right) if (!a.has(key)) problems.push(labelB + ' has ' + key + ', ' + labelA + ' does not')
}

function blockKeys(text, startMarker, label) {
  const start = text.indexOf(startMarker)
  if (start < 0) return new Map()
  const rest = text.slice(start + startMarker.length)
  const end = rest.indexOf('\n}')
  const body = end < 0 ? rest : rest.slice(0, end)
  const entries = new Map()
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*'([^']+)'\s*:\s*(.*)$/)
    if (!m) continue
    if (entries.has(m[1])) problems.push(label + ': duplicate key ' + m[1])
    /* 中英都为空串时占位符与键集都一致, 只有单独的空值检查能拦住 */
    const literal = m[2].trim().replace(/,$/, '').trim()
    if (literal === "''" || literal === '""') problems.push(label + ': empty value for ' + m[1])
    entries.set(m[1], m[2])
  }
  return entries
}

/* 占位符按出现次数比较: 只比集合会漏掉中英重复次数不同 */
function placeholders(value) {
  const counts = new Map()
  for (const m of value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  return counts
}

function diffPlaceholders(a, b, labelA, labelB) {
  for (const [name, count] of a) {
    const other = b.get(name) ?? 0
    if (other !== count) problems.push(labelA + ' has {' + name + '} x' + count + ', ' + labelB + ' has x' + other)
  }
  for (const [name, count] of b) {
    if (!a.has(name)) problems.push(labelB + ' has {' + name + '} x' + count + ', ' + labelA + ' does not')
  }
}

/* 解析 endtime 为 UTC 毫秒; 无效日期/越界时分秒/非法偏移返回 null */
function parseEndtime(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\+(\d{2}):(\d{2})$/.exec(value ?? '')
  if (m === null) return null
  const [year, month, day, hour, minute, second, offHour, offMinute] = m.slice(1).map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || offHour > 23 || offMinute > 59) return null
  const offsetMs = (offHour * 60 + offMinute) * 60000
  const utc = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs
  const local = new Date(utc + offsetMs)
  /* Date 会把 2 月 30 日之类滚到下月, 回读字段不一致即判非法 */
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day
    || local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) return null
  return utc
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name)
    if (name.isDirectory()) walk(path, out)
    else if (name.name.endsWith('.ts') || name.name.endsWith('.tsx')) out.push(path.replace(/\\/g, '/'))
  }
  return out
}

function skipSpace(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++
  return i
}

function readQuoted(text, start) {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === quote) return { end: i + 1, value: text.slice(start + 1, i) }
    i++
  }
  return null
}

/* 无插值的模板字面量等价于字符串字面量; 出现 ${ 即视为动态键 */
function readTemplate(text, start) {
  let i = start + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '$' && text[i + 1] === '{') return { end: -1, value: null }
    if (text[i] === '`') return { end: i + 1, value: text.slice(start + 1, i) }
    i++
  }
  return null
}

/* 从 '(' 起跳过配平括号, 用于跨过 .replace(...) 的第二个实参继续找链式调用 */
function skipBalanced(text, openIndex) {
  let depth = 0
  let i = openIndex
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      const literal = readQuoted(text, i)
      i = literal === null ? text.length : literal.end
      continue
    }
    if (ch === '`') {
      i++
      while (i < text.length && text[i] !== '`') i += text[i] === '\\' ? 2 : 1
      i++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return text.length
}

const zhText = readFileSync('src/translation/zh-CN.ini', 'utf8')
const enText = readFileSync('src/translation/en-US.ini', 'utf8')
const exampleText = readFileSync('src/translation/.example_zh-CN.ini', 'utf8')
const zh = parseIni(zhText, 'zh-CN.ini', 'translation')
const en = parseIni(enText, 'en-US.ini', 'translation')
const example = parseIni(exampleText, '.example_zh-CN.ini', 'translation')

diffKeys(zh.entries, en.entries, 'zh-CN.ini', 'en-US.ini')
diffKeys(zh.entries, example.entries, 'zh-CN.ini', '.example_zh-CN.ini')
if (zhText !== exampleText) problems.push('.example_zh-CN.ini differs from zh-CN.ini')

const META_KEYS = ['for', 'lang', 'name', 'endtime']
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const version = pkg.version
const endtimes = new Map()
for (const [file, parsed, lang] of [['zh-CN.ini', zh, 'zh-CN'], ['en-US.ini', en, 'en-US'], ['.example_zh-CN.ini', example, 'zh-CN']]) {
  if (parsed.meta.get('for') !== 'v' + version) problems.push(file + ': for=' + (parsed.meta.get('for') ?? '<missing>') + ', expected v' + version)
  if (parsed.meta.get('lang') !== lang) problems.push(file + ': lang=' + (parsed.meta.get('lang') ?? '<missing>') + ', expected ' + lang)
  const endtime = parsed.meta.get('endtime') ?? ''
  const ms = parseEndtime(endtime)
  if (ms === null) problems.push(file + ': endtime is not a valid yyyy-MM-dd HH:mm:ss+HH:mm timestamp: ' + endtime)
  else endtimes.set(file, ms)
  diffKeys(new Set(META_KEYS), new Set(parsed.meta.keys()), file + ' meta', file + ' meta')
}
if (endtimes.size > 0) {
  const distinct = new Set(endtimes.values())
  if (distinct.size > 1) problems.push('endtime differs between translation files: ' + [...endtimes].map(([file, ms]) => file + '=' + new Date(ms).toISOString()).join(', '))
  const DAY_MS = 24 * 60 * 60 * 1000
  const MAX_AGE_DAYS = 366
  const now = Date.now()
  for (const [file, ms] of endtimes) {
    if (ms > now + DAY_MS) problems.push(file + ': endtime is in the future')
    else if (now - ms > MAX_AGE_DAYS * DAY_MS) problems.push(file + ': endtime is older than ' + MAX_AGE_DAYS + ' days; update it after maintaining the translations')
  }
}

/* 英文侧残留中文或全角标点是最容易漏的错译形态: 值里出现 CJK 或全角/中日韩符号区即报 */
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/
for (const [key, value] of en.entries) if (CJK.test(value)) problems.push('en-US.ini: CJK text in value of ' + key)

for (const [key, value] of zh.entries) {
  const other = en.entries.get(key)
  if (other === undefined) continue
  diffPlaceholders(placeholders(value), placeholders(other), 'zh ' + key, 'en ' + key)
}

const locales = readFileSync('src/client/locales.ts', 'utf8')
const dictZh = blockKeys(locales, 'export const zh: WakatimeDict = {', 'locales.zh')
const dictEn = blockKeys(locales, 'export const en: WakatimeDict = {', 'locales.en')
const typeBlock = locales.slice(locales.indexOf('export type WakatimeKey ='), locales.indexOf('export const zh'))
const declared = new Set([...typeBlock.matchAll(/\|\s*'([^']+)'/g)].map((m) => m[1]))
diffKeys(dictZh, dictEn, 'locales.zh', 'locales.en')
diffKeys(declared, dictZh, 'WakatimeKey', 'locales.zh')
/* 客户端占位符也要中英一致: 只比键集会漏掉 {name} 被写成 {user} 这类 */
for (const [key, raw] of dictZh) {
  const other = dictEn.get(key)
  if (other === undefined) continue
  diffPlaceholders(placeholders(raw), placeholders(other), 'locales.zh ' + key, 'locales.en ' + key)
}

const used = new Set()
const clientUsed = new Set()
/* 模板键 -> 代码中 .replace('{name}', ...) 实际替换掉的占位符名 */
const hostReplaced = new Map()
const clientReplaced = new Map()
function noteReplaced(map, key, name) {
  if (!map.has(key)) map.set(key, new Set())
  map.get(key).add(name)
}
function noteReplacementChain(text, afterClose, kind, key) {
  let cursor = afterClose
  while (cursor < text.length) {
    const rest = text.slice(cursor)
    const m = /^\s*\.replace(?:All)?\(\s*(['"])\{([a-zA-Z0-9_]+)\}\1\s*,/.exec(rest)
    if (m === null) break
    noteReplaced(kind === 'translate' ? hostReplaced : clientReplaced, key, m[2])
    cursor = skipBalanced(text, cursor + rest.indexOf('('))
  }
}

for (const file of walk('src')) {
  if (file.startsWith('src/translation/')) continue
  const text = readFileSync(file, 'utf8')
  /* 只接受完整的单个字符串字面量: 字面量前缀 + 拼接、模板插值、变量、三元都算动态键 */
  for (const m of text.matchAll(/(?<![\w.])(translate|t)\(\s*/g)) {
    const kind = m[1]
    const argStart = m.index + m[0].length
    const line = text.slice(0, m.index).split('\n').length
    const first = text[argStart]
    let literal = null
    if (first === "'" || first === '"') literal = readQuoted(text, argStart)
    else if (first === '`') literal = readTemplate(text, argStart)
    if (literal === null || literal.value === null) {
      problems.push(file + ':' + line + ': dynamic i18n key (' + (first ?? '<eof>') + '...); use a complete string literal')
      continue
    }
    const after = skipSpace(text, literal.end)
    const next = text[after]
    if (next !== ')' && next !== ',') {
      problems.push(file + ':' + line + ': dynamic i18n key (' + first + '...); use a complete string literal')
      continue
    }
    if (kind === 'translate') used.add(literal.value)
    if (kind === 't' && file.startsWith('src/client/')) clientUsed.add(literal.value)
    if (next === ')') noteReplacementChain(text, after + 1, kind, literal.value)
  }
}

/* 占位符与替换点互相覆盖: 模板里有的都要被替换, 替换的也必须在模板里, 否则界面会露出 {name} 或替换落空 */
function checkReplacements(templates, replaced, label) {
  for (const [key, names] of replaced) {
    const template = templates.get(key)
    if (template === undefined) continue
    const counts = placeholders(template)
    for (const name of names) if (!counts.has(name)) problems.push(label + ' ' + key + ': .replace targets {' + name + '} but the template has no such placeholder')
  }
  for (const [key, template] of templates) {
    const counts = placeholders(template)
    if (counts.size === 0) continue
    const names = replaced.get(key) ?? new Set()
    for (const name of counts.keys()) if (!names.has(name)) problems.push(label + ' ' + key + ': placeholder {' + name + '} is never replaced by code')
  }
}
checkReplacements(zh.entries, hostReplaced, 'zh-CN.ini')
checkReplacements(new Map([...dictZh].map(([key, raw]) => [key, raw.trim().replace(/,$/, '')])), clientReplaced, 'locales.zh')

/* 翻译文件必须进入构建复制清单与运行白名单: 漏加时产物缺该语言, 宿主文案整体退化为键名 */
const languageFiles = readdirSync('src/translation')
  .filter((name) => name.endsWith('.ini') && !name.startsWith('.'))
  .map((name) => name.slice(0, -4))
const languages = new Set(languageFiles)
const tsdownConfig = readFileSync('tsdown.config.ts', 'utf8')
const copyBlock = tsdownConfig.slice(tsdownConfig.indexOf('copy:'), tsdownConfig.indexOf(']', tsdownConfig.indexOf('copy:')))
const copied = new Set([...copyBlock.matchAll(/src\/translation\/([^'"\s]+)\.ini/g)].map((m) => m[1]))
diffKeys(languages, copied, 'src/translation/*.ini', 'tsdown.config.ts copy')

const constantsText = readFileSync('src/constants.ts', 'utf8')
const supportedMatch = /export const SUPPORTED_LANGUAGES\s*=\s*\[([^\]]*)\]/.exec(constantsText)
const supported = supportedMatch === null
  ? new Set()
  : new Set([...supportedMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]))
if (supportedMatch === null) problems.push('src/constants.ts: SUPPORTED_LANGUAGES literal not found')
else diffKeys(languages, supported, 'src/translation/*.ini', 'SUPPORTED_LANGUAGES')

const configText = readFileSync('src/config.ts', 'utf8')
const localeSchemaLine = configText.split(/\r?\n/).find((line) => /locale:\s*Schema\./.test(line)) ?? ''
const schemaLanguages = new Set([...localeSchemaLine.matchAll(/Schema\.const\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]))
if (schemaLanguages.size === 0) problems.push('src/config.ts: locale schema constants not found')
else diffKeys(languages, schemaLanguages, 'src/translation/*.ini', 'config.ts locale schema')

for (const file of ['src/runtime-config.ts', 'src/translation/index.ts']) {
  if (!readFileSync(file, 'utf8').includes('SUPPORTED_LANGUAGES')) problems.push(file + ': locale whitelist validation does not use SUPPORTED_LANGUAGES')
}

/* 两版 README 的版本徽章与兼容范围必须与 package.json 一致: 改版本/范围时最容易漏的一处 */
for (const file of ['README.md', 'README.en-US.md']) {
  const text = readFileSync(file, 'utf8')
  if (!text.includes('badge/Version-' + version + '-')) problems.push(file + ': version badge text is not Version-' + version)
  if (!text.includes('/tree/v' + version + ')')) problems.push(file + ': version badge link does not point to tree/v' + version)
  for (const field of ['node', 'dsh']) {
    const range = pkg.engines?.[field]
    if (typeof range !== 'string' || !text.includes('`' + range + '`')) problems.push(file + ': engines.' + field + ' range `' + range + '` is missing')
  }
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (range === pkg.engines?.dsh) continue
    if (!text.includes(range)) problems.push(file + ': peer range for ' + name + ' (' + range + ') is missing')
  }
}

for (const key of clientUsed) if (!declared.has(key)) problems.push('client t() key missing from WakatimeKey: ' + key)
for (const key of declared) if (!clientUsed.has(key)) problems.push('client key declared but never used by t(): ' + key)
for (const [key, value] of dictEn) if (CJK.test(value)) problems.push('locales.en: CJK text in value of ' + key)
for (const key of used) if (!zh.entries.has(key)) problems.push('translate key missing from zh-CN.ini: ' + key)
for (const key of zh.entries.keys()) if (!used.has(key)) problems.push('unused host key in zh-CN.ini: ' + key)

if (problems.length > 0) {
  for (const problem of problems) console.error('[i18n] ' + problem)
  console.error('[i18n] ' + problems.length + ' problem(s) found')
  process.exitCode = 1
} else {
  console.log('[i18n] ok: ' + zh.entries.size + ' host keys, ' + dictZh.size + ' client keys')
}
