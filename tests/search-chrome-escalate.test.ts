// 1.20.0-rc.8 — task_1B.1：有头接管（bot wall 之后的唯一出路）。
//
// 断言三件**只能从 argv 看到**的事：
//   ① 重起那次 argv 里没有 `--headless`（人要看得到窗口才能点复选框）；
//   ② `--user-data-dir=` 升级前后逐字符相同（登录态/解决过验证码的 cookie 都在这）；
//   ③ profile 目录里的既有文件还在（只杀进程，不删 profile）。
//
// 为什么打桩 spawn 而不真起 Chrome：同 tests/search-chrome-argv.test.ts ——
// `--proxy-bypass-list=<-loopback>;…` 里的尖括号喂给 .cmd 会被当重定向吞掉，
// 打桩在 spawn 这一层是唯一既跨平台又能看到真实 argv 的位置。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureQuickSearchChrome,
  escalateQuickSearchChromeToHeaded,
  shutdownAllQuickSearchChrome,
  profileDirFor,
} from '../src/search-chrome.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  announce: { wsUrl: '' },
}))

vi.mock('node:child_process', async () => {
  // 工厂先于静态 import 执行 → 这里不能引用顶部 import 的 EventEmitter（TDZ）
  const { EventEmitter } = await import('node:events')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  class FakeChild extends EventEmitter {
    pid = 424_242
    stderr = new EventEmitter()
    stdout = new EventEmitter()
    stdin = null
    killed = false
    kill(): boolean {
      this.killed = true
      return true
    }
  }
  return {
    ...real,
    spawn: (command: string, args: string[]) => {
      captured.calls.push({ command, args })
      const child = new FakeChild()
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from(`DevTools listening on ${captured.announce.wsUrl}\n`))
      })
      return child
    },
  }
})

const dirs: string[] = []
const servers: Server[] = []
let currentDir = ''

beforeEach(() => {
  captured.calls.length = 0
})

afterEach(async () => {
  // 池是模块级的：不把上个用例的槽收干净，下个用例会复用旧槽、spawn 根本不被调用
  if (currentDir !== '') await shutdownAllQuickSearchChrome(currentDir).catch(() => {})
  currentDir = ''
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  for (const server of servers.splice(0)) server.close()
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-escalate-'))
  dirs.push(dir)
  currentDir = dir
  return dir
}

async function fakeCdp(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/json/version') === true) {
      const port = (server.address() as { port: number }).port
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }))
      return
    }
    res.statusCode = 404
    res.end('nope')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return `ws://127.0.0.1:${port}/devtools/browser/fake`
}

function userDataDirOf(argv: string[]): string {
  const hit = argv.find((arg) => arg.startsWith('--user-data-dir='))
  return hit === undefined ? '' : hit.slice('--user-data-dir='.length)
}

describe('escalateQuickSearchChromeToHeaded（task_1B.1）', () => {
  it('槽不存在 → {ok:false, reason} 且不抛、不起进程', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const result = await escalateQuickSearchChromeToHeaded(dir, 'proxy')

    expect(result.ok).toBe(false)
    expect(result.reason).toBe('slot-not-running')
    expect(captured.calls).toHaveLength(0)
  })

  it('无头 → 有头：同 profile 重起，argv 里不再有 --headless', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const headless = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'proxy',
      proxy: 'http://127.0.0.1:7890',
      headless: true,
      keepAliveMs: 0,
    })
    expect(captured.calls).toHaveLength(1)
    expect(captured.calls[0]!.args).toContain('--headless=new')

    const result = await escalateQuickSearchChromeToHeaded(dir, 'proxy', { keepAliveMs: 0 })

    expect(result.ok).toBe(true)
    expect(result.reused).toBe(false)
    expect(result.pid).toBeGreaterThan(0)
    expect(result.port).toBeGreaterThan(0)
    // profile 路径升级前后必须一字不差
    expect(result.profileDir).toBe(headless.profileDir)
    expect(result.profileDir).toBe(profileDirFor(dir, 'proxy'))

    expect(captured.calls).toHaveLength(2)
    const escalatedArgv = captured.calls[1]!.args
    expect(escalatedArgv.filter((arg) => arg.startsWith('--headless'))).toEqual([])
    expect(userDataDirOf(escalatedArgv)).toBe(headless.profileDir)
    // 出口代理不能因为升级就丢了（丢了就是静默换出口）
    expect(escalatedArgv).toContain('--proxy-server=http://127.0.0.1:7890')
  })

  it('profile 不删：既有文件与 cookie 在升级后仍在，Singleton 锁被清掉', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const headless = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'direct',
      proxy: '',
      headless: true,
      keepAliveMs: 0,
    })

    // 模拟上一次运行留下的产物：一个 cookie 文件 + 强杀残留的单实例锁
    const cookieFile = path.join(headless.profileDir, 'Cookies')
    await writeFile(cookieFile, 'persisted-login-state', 'utf8')
    await writeFile(path.join(headless.profileDir, 'SingletonLock'), 'stale', 'utf8')

    const result = await escalateQuickSearchChromeToHeaded(dir, 'direct', { keepAliveMs: 0 })
    expect(result.ok).toBe(true)

    // cookie 存活
    expect(await readFile(cookieFile, 'utf8')).toBe('persisted-login-state')
    // 残留锁被清（否则新实例认为 profile 被占用，一个窗口都不出现）
    await expect(stat(path.join(headless.profileDir, 'SingletonLock'))).rejects.toThrow()
    // profile 目录本身还在
    expect((await stat(headless.profileDir)).isDirectory()).toBe(true)
  })

  it('已是有头态 → 幂等复用，不重起（重起会丢掉当前页面）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    // headless:false = 一上来就有头（1.20.0 起默认无头，所以这里必须显式关掉）
    const headed = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'direct',
      proxy: '',
      headless: false,
      keepAliveMs: 0,
    })
    expect(captured.calls).toHaveLength(1)

    const result = await escalateQuickSearchChromeToHeaded(dir, 'direct', { keepAliveMs: 0 })

    expect(result.ok).toBe(true)
    expect(result.reused).toBe(true)
    expect(result.pid).toBe(headed.pid)
    expect(result.profileDir).toBe(headed.profileDir)
    expect(captured.calls).toHaveLength(1)
  })
})
