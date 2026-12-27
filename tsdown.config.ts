/*
 * tsdown 打包配置(host 面 + client 面)
 * 作者: JularDepick
 *
 * host 面:ESM(.mjs + .d.mts),与 package.json 的 main/types 对齐,
 * 翻译 ini 随产物复制到 dist/ 根。
 * client 面:浏览器 bundle(dist/client.js),格式为
 * window.__ModuleLoader__.load({ id, factory }) 的 CJS 包装,
 * 平台模块 external、其余内联;CSS Modules 经 lightningcss 编译为类名映射,
 * 样式文本经官方模块元数据 meta.stylesheets 交由宿主渲染器安装/回收。
 * 产物格式细节与机制说明见 docs/tech-spec/dsh-web-tab-experience.md。
 */

import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve as resolvePath } from 'node:path'
import { defineConfig } from 'tsdown'
import { transform } from 'lightningcss'

/* 浏览器平台模块:共享基座(= 外壳冻结模块表 + immediately 层应答)里的词,
   client 产物以此为 external。支持范围内的 0.3.0/0.4.0 线共用该基座:外壳冻结表为 cordis/zod/
   dsh-client-store(见 web-frontend 的 staticModules),react 家族由 ui-react
   的 provides 应答(react、react/jsx-runtime、react-dom、react-dom/client、
   @tanstack/react-virtual),ui-slots/ui-primitives/ui-dockkit 各自以
   immediately 层应答自己的包名。本插件只用到下列 9 个,其余基座词(如 zod、
   @tanstack/react-virtual)未使用,故不入表 */
const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

/* 平台共享基座之外的 @deepseek-ai/* 不允许值导入 */
const CLIENT_EXTERNALS: readonly string[] = [...PLATFORM_MODULES]

/* CSS Modules 虚拟 id 包装:后缀不能是 .css,否则被 tsdown 自带 css 管线接管 */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/* 跨插件 value 导入门:仅放行平台模块,其余 @deepseek-ai 一律构建错误 */
const purityPlugin = {
  name: 'dsh-client-bundle-purity',
  resolveId(source: string) {
    if (!source.startsWith('@deepseek-ai/')) return null
    if (CLIENT_EXTERNALS.includes(source)) return null
    throw new Error(
      `client bundle purity: "${source}" is not a platform module (CLIENT_EXTERNALS) — `
      + 'cross-plugin value imports are forbidden; use type-only imports and cordis services',
    )
  },
}

/* CSS Modules 插件:lightningcss 编译出类名映射与样式文本;
   样式文本不进模块副作用, 由下方 meta.stylesheets 注册给宿主渲染器 */
function compileCssModule(fileId: string, source: Buffer | string) {
  const { code, exports: cssExports } = transform({
    filename: fileId,
    code: source,
    cssModules: { pattern: '[hash]_[local]' },
    minify: true,
  })
  const classMap: Record<string, string> = {}
  for (const [local, exp] of Object.entries(cssExports ?? {})) classMap[local] = exp.name
  return { css: code.toString(), classMap }
}

function cssModulesPlugin() {
  return {
    name: 'dsh-css-modules',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? resolvePath(dirname(importer), source) : source
      /* 虚拟 id 用相对仓库根的路径: 绝对路径会被 tsdown 写进产物的 //#region 注释,
         把构建机的用户目录带进发布产物 */
      return CSS_VIRTUAL_PREFIX + relative(process.cwd(), abs) + CSS_VIRTUAL_SUFFIX
    },
    async load(this: { addWatchFile: (id: string) => void }, virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = resolvePath(process.cwd(), virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length))
      this.addWatchFile(fileId)
      const { classMap } = compileCssModule(fileId, await readFile(fileId))
      return `export default ${JSON.stringify(classMap)};`
    },
  }
}

const NODE_ENV = process.env.NODE_ENV ?? 'production'

/* 每次输出构建时重新读取并编译客户端样式表: watch 重建拿到的是当前 CSS, 不是启动快照.
   以官方模块元数据格式提供: 路径相对包根, 文本延迟到渲染器读取 */
function buildClientMeta(): string {
  const clientDir = resolvePath(process.cwd(), 'src/client')
  const files = (readdirSync(clientDir, { recursive: true, encoding: 'utf8' }) as string[])
    .filter((name) => name.endsWith('.module.css'))
    .map((name) => resolvePath(clientDir, name))
    .sort()
  const stylesheets = files.map((fileId) => {
    const packagePath = relative(process.cwd(), fileId).replaceAll('\\', '/')
    const { css } = compileCssModule(fileId, readFileSync(fileId))
    return `${JSON.stringify(packagePath)}: { text: () => ${JSON.stringify(css)} }`
  }).join(', ')
  return `() => ({ stylesheets: { ${stylesheets} } })`
}

export default defineConfig([
  /* host 面(节点端) */
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    dts: true,
    clean: true,
    sourcemap: false,
    copy: ['src/translation/zh-CN.ini', 'src/translation/en-US.ini'],
  },
  /* client 面(浏览器端) */
  {
    name: 'dsh-wakatime-plugin/client',
    entry: { client: 'src/client/index.ts' },
    outDir: 'dist',
    format: 'cjs',
    platform: 'browser',
    dts: false,
    /* 不发布 source map: 它内联 6 个源文件的全文, 与 client 产物只对外暴露构建结果的口径不符 */
    sourcemap: false,
    clean: false,
    external: [...CLIENT_EXTERNALS],
    define: {
      'process.env.NODE_ENV': JSON.stringify(NODE_ENV),
      'import.meta.env.MODE': JSON.stringify(NODE_ENV),
      'import.meta.env': JSON.stringify({ MODE: NODE_ENV }),
    },
    noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
    plugins: [purityPlugin, cssModulesPlugin()],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: () => `window.__ModuleLoader__.load({ id: "dsh-wakatime-plugin", meta: ${buildClientMeta()}, factory: (require) => {`,
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  },
])
