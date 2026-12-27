/*
 * 跨进程存储原语:文件锁、原子写入与 mtime 读取
 * 作者: JularDepick
 *
 * 同一 OS 用户下的多个 dsh profile(desktop / web 等)共享同一份插件数据目录,
 * 各进程独立运行、各自防抖落盘, 因此写文件必须满足三点:
 * 1. 互斥: 以锁目录承载持有者条目, 只让字典序最早的未过期条目进入临界区;
 * 2. 原子: 先写同目录临时文件再 rename, 避免读到写了一半的内容;
 * 3. 合并前重读: 调用方持锁期间重新读盘, 以磁盘为基底叠加本进程增量.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, utimes } from 'node:fs/promises'
import { open, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { STALE_TEMP_MAX_AGE_MS } from '../constants'

export interface LockOptions {
  /* 锁持有者条目最长存活时长, 超过视为陈旧 */
  ttlMs: number
  /* 抢锁重试次数 */
  retries: number
  /* 退避基数(按尝试次数线性递增) */
  backoffMs: number
  /* 持锁期间的续期间隔(刷新自己条目的时间戳,避免长事务被判为陈旧) */
  renewMs: number
}

/* 等待若干毫秒(与其它定时等待一致: 不拖住宅主退出) */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/* 持有者条目名: 16 位毫秒时间戳定序(同毫秒再按 pid 与随机令牌定序), 后创建者的条目名总是更大 */
function ownerEntryName(now: number): string {
  return `${String(now).padStart(16, '0')}-${process.pid}-${randomUUID()}`
}

/* 扫描锁目录: 未过期条目按名字排序(最早的持有者在前), 过期条目单列 */
async function scanLockOwners(lockDir: string, now: number, ttlMs: number): Promise<{ live: string[], stale: string[] }> {
  const live: string[] = []
  const stale: string[] = []
  let names: string[]
  try { names = await readdir(lockDir) } catch { return { live, stale } }
  for (const name of names) {
    try {
      const info = await stat(join(lockDir, name))
      if (!info.isFile()) continue
      if (now - info.mtimeMs > ttlMs) stale.push(name)
      else live.push(name)
    } catch {
      /* 条目刚被释放: 跳过 */
    }
  }
  live.sort()
  return { live, stale }
}

/* 清理早已过期的其它持有者条目(只清超过两倍 TTL 的, 避免误删刚到期的条目) */
async function cleanupStaleOwners(lockDir: string, ttlMs: number, ownName: string): Promise<void> {
  const now = Date.now()
  let names: string[]
  try { names = await readdir(lockDir) } catch { return }
  for (const name of names) {
    if (name === ownName) continue
    const path = join(lockDir, name)
    try {
      const info = await stat(path)
      if (info.isFile() && now - info.mtimeMs > ttlMs * 2) await unlink(path)
    } catch { /* 已被别的进程清理 */ }
  }
}

/* 取得锁前的短暂复核等待: 保持引用, 不能被 unref 定时器跳过 */
function settle(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/* 持锁执行: 锁是目录 lockPath, 每个竞争者只创建/续期/删除自己的唯一持有者条目.
   互斥: 目录中未过期条目里名字最早者才是持有者; 条目名以毫秒时间戳开头, 后创建者不会排在前面,
   同毫秒竞争者靠取得前的短暂复核看到彼此, 只有一个能进入临界区.
   续期只 utimes 自己的条目, 释放只 unlink 自己的条目: 不存在"读到旧内容后覆盖别人新锁"的窗口.
   过期条目(持有者崩溃或长时间卡顿)只被忽略, 不影响新持有者; 取得后顺带清理早已过期的残留 */
export async function withFileLock<T>(lockPath: string, options: LockOptions, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= options.retries; attempt++) {
    const existing = await stat(lockPath).catch(() => null)
    /* 兼容旧版遗留的锁文件(普通文件而非目录): 过期的直接清掉, 未过期的等待其自然过期 */
    if (existing !== null && !existing.isDirectory()) {
      if (Date.now() - existing.mtimeMs > options.ttlMs) await unlink(lockPath).catch(() => {})
      if (attempt === options.retries) break
      await sleep(options.backoffMs * (attempt + 1))
      continue
    }
    /* 目录已存在时 mkdir recursive 直接成功; 若路径刚被建成旧版文件则这里失败, 交给下一次尝试重新判定 */
    try {
      await mkdir(lockPath, { recursive: true, mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const createdAt = Date.now()
    const name = ownerEntryName(createdAt)
    const entryPath = join(lockPath, name)
    const token = `${process.pid} ${createdAt} ${randomUUID()}`
    try {
      await writeFile(entryPath, token, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      if (attempt === options.retries) break
      await sleep(options.backoffMs * (attempt + 1))
      continue
    }
    let acquired = false
    try {
      const scan = await scanLockOwners(lockPath, Date.now(), options.ttlMs)
      if (scan.live[0] === name) {
        /* 若仍与创建处于同一毫秒, 等过这一毫秒再复核: 同毫秒竞争者可能稍后才可见;
           已过该毫秒则后创建者的条目名一定更大, 无需再等 */
        for (let tick = 0; tick < 10 && Date.now() <= createdAt; tick += 1) await settle(1)
        const confirmed = await scanLockOwners(lockPath, Date.now(), options.ttlMs)
        if (confirmed.live[0] === name) acquired = true
      }
    } finally {
      if (!acquired) await unlink(entryPath).catch(() => {})
    }
    if (!acquired) {
      if (attempt === options.retries) break
      await sleep(options.backoffMs * (attempt + 1))
      continue
    }
    await cleanupStaleOwners(lockPath, options.ttlMs, name)
    /* 持锁期间定时续期: 只刷新自己条目的 mtime; 条目被清理(例如本进程卡顿超过 TTL)时停止续期,
       其它进程可凭过期判定接管 */
    let released = false
    let renewal: Promise<void> = Promise.resolve()
    const renew = setInterval(() => {
      renewal = renewal.then(async () => {
        if (released) return
        try {
          const now = new Date()
          await utimes(entryPath, now, now)
        } catch {
          clearInterval(renew)
        }
      }).catch(() => {})
    }, options.renewMs)
    renew.unref?.()
    try {
      return await run()
    } finally {
      clearInterval(renew)
      released = true
      await renewal.catch(() => {})
      /* 只删除自己的唯一条目: 不会误删已被其它持有者接管的锁 */
      await unlink(entryPath).catch(() => {})
    }
  }
  throw new Error('storage lock timeout')
}

/* 原子写入:临时文件 + rename(同目录保证同一文件系统).
   写临时文件与改名任一步失败都要清掉临时文件: 磁盘满时否则每次写入都会在数据目录留一个 .tmp */
export async function writeFileAtomic(path: string, text: string, mode = 0o600): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
  try {
    /* 先 fsync 再改名: rename 只保证"名字"原子, 不保证内容已经落盘,
       断电后可能留下路径存在但内容为空或被截断的文件 */
    const handle = await open(temp, 'w', mode)
    try {
      await handle.writeFile(text, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
    /* 改名本身也要落盘, 否则目录项可能回退到旧名字; Windows 不支持目录 fsync, 失败忽略 */
    await syncDirectory(dirname(path))
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/* 同步目录项: 平台不支持(Windows)或权限不足时静默跳过, 不作为写入失败 */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch { /* 忽略: 目录 fsync 属于尽力而为 */ }
}

/* 清理原子写残留: 进程被杀会在数据目录留下 "<文件名>.<pid>.<时间戳>.<随机>.tmp",
   启动时只删除超过 STALE_TEMP_MAX_AGE_MS 的, 避免误删其它进程正在写的临时文件 */
export async function cleanupStaleTempFiles(path: string): Promise<number> {
  const dir = dirname(path)
  const prefix = basename(path) + '.'
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
    const temp = join(dir, name)
    try {
      const info = await stat(temp)
      if (Date.now() - info.mtimeMs < STALE_TEMP_MAX_AGE_MS) continue
      await unlink(temp)
      removed += 1
    } catch {
      /* 已被别的进程清理或无权访问: 跳过 */
    }
  }
  return removed
}

/* 文件 mtime;不存在或失败返回 null(用于检测其它进程的写入) */
export async function fileMtime(path: string): Promise<number | null> {
  try {
    const info = await stat(path)
    return info.mtimeMs
  } catch {
    return null
  }
}

/* 文件字节数;不存在或失败返回 null(辅助检测 mtime 未推进的外部替换) */
export async function fileSize(path: string): Promise<number | null> {
  try {
    const info = await stat(path)
    return info.size
  } catch {
    return null
  }
}

/* 读取状态: 区分"文件不存在"与"存在但读不出或不是合法 JSON",
   后者不能再被当成空数据覆盖(否则一次读失败就会把历史数据清零) */
export interface JsonFileState {
  /* missing 不存在 / ok 合法 / corrupt 解析失败 / unreadable 存在但读不出(权限或占用) */
  state: 'missing' | 'ok' | 'corrupt' | 'unreadable'
  value?: unknown
}

export async function readJsonFileState(path: string): Promise<JsonFileState> {
  let text: string
  try {
    text = await readFile(path, 'utf-8')
  } catch (error) {
    /* 只有"不存在"可以当作空数据处理; 权限或占用导致的读失败必须区分开,
       否则会把读不出的文件当成空文件覆盖掉 */
    const code = (error as NodeJS.ErrnoException).code
    return { state: code === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  try {
    /* Windows 记事本另存会给 UTF-8 加 BOM: 直接 parse 会把整份配置判成损坏并触发归档重建 */
    return { state: 'ok', value: JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text) as unknown }
  } catch {
    return { state: 'corrupt' }
  }
}

/* 归档一个文件: 重命名为 <路径>.<标签>.<时间戳>.bak, 返回归档后的路径(失败返回 null).
   用重命名而不是复制, 归档后原路径不再存在, 后续写入可以正常建立新文件;
   时间戳后缀保证反复归档不会覆盖上一次的痕迹;
   返回路径让调用方能在后续写盘失败时把原文件改回去, 避免"归档成功、写入失败"留下空洞 */
export async function archiveFileWithPath(path: string, tag: string): Promise<string | null> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const archived = `${path}.${tag}.${stamp}.bak`
  try {
    await rename(path, archived)
    return archived
  } catch {
    return null
  }
}

/* 归档并只关心成败(其余调用点沿用) */
export async function archiveFile(path: string, tag: string): Promise<boolean> {
  return (await archiveFileWithPath(path, tag)) !== null
}
