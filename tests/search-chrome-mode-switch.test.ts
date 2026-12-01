// 1.20.0-rc.13 —— 按级别换模式：ensure 的 headless 参数不许被静默降级。
//
// 背景（2026-12-01 真机）：外网浏览器档（yandex）无头必撞 SmartCaptcha，
// 而请求方显式传 headless:false 时，旧实现会「复用记录里的无头实例」——
// 于是上层以为已经转有头，实际还是无头，再撞一次验证码，日志里毫无异常。
//
// 本用例钉四条（全部只能从 argv 看）：
//   ① 无头实例在跑 + 请求有头 → 重起一次，argv 无 --headless，--user-data-dir 逐字符相同；
//   ② 已经是目标模式 → 幂等复用，spawn 不再发生；
//   ③ 有头实例在跑 + 默认请求 → 仍复用接管态（回落只能走 revert，不许被普通请求推翻）；
//   ④ 跨进程只剩磁盘记录时同样生效。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ensureQuickSearchChrome, shutdownAllQuickSearchChrome, profileDirFor } from '../src/search-chrome.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  victims: [] as import('node:child_process').ChildProcess[],
  announce: { wsUrl: '' },
}))

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  class FakeChild extends EventEmitter {
    pid = 0
    stderr = new EventEmitter()
    stdout = new EventEmitter()
    stdin = null
    killed = false
    private victim: import('node:child_process').ChildProcess | null = null
    adopt(victim: import('node:child_process').ChildProcess, pid: number): void {
      this.victim = victim
      this.pid = pid
    }
    kill(): boolean {
      this.killed = true
      try { this.victim?.kill('SIGKILL') } catch { /* ignore */ }
      return true
    }
  }
  return {
    ...real,
    spawn: (command: string, args: string[]) => {
      captured.calls.push({ command, args })
      const child = new FakeChild()
      // 真 pid 交给被驱动代码（isAlive/waitForPidGone 都要看真进程），stderr 由我们代播
      const victim = real.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
      child.adopt(victim, victim.pid ?? 0)
      captured.victims.push(victim)
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('DevTools listening on ' + captured.announce.wsUrl + '\n'))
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
  for (const victim of captured.victims.splice(0)) { try { victim.kill('SIGKILL') } catch { /* ignore */ } }
  if (currentDir !== '') await shutdownAllQuickSearchChrome(currentDir).catch(() => {})
  currentDir = ''
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  for (const server of servers.splice(0)) server.close()
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-mode-'))
  dirs.push(dir)
  currentDir = dir
  return dir
}

async function fakeCdp(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/json/version') === true) {
      const port = (server.address() as { port: number }).port
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }))
      return
    }
    res.statusCode = 404
    res.end('nope')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return 'ws://127.0.0.1:' + port + '/devtools/browser/fake'
}

const userDataDirOf = (argv: string[]): string => {
  const hit = argv.find((arg) => arg.startsWith('--user-data-dir='))
  return hit === undefined ? '' : hit.slice('--user-data-dir='.length)
}
const hasHeadlessFlag = (argv: string[]): boolean => argv.some((arg) => arg.startsWith('--headless'))

describe('ensure 的 headless 参数按级别生效（rc.13）', () => {
  it('无头实例在跑 + 请求有头 → 同 profile 重起，不降级', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const first = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://127.0.0.1:7890', headless: true, keepAliveMs: 0 })
    expect(captured.calls).toHaveLength(1)
    expect(hasHeadlessFlag(captured.calls[0]!.args)).toBe(true)

    const headed = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://127.0.0.1:7890', headless: false, keepAliveMs: 0 })

    expect(captured.calls).toHaveLength(2)
    const argv = captured.calls[1]!.args
    expect(hasHeadlessFlag(argv)).toBe(false)
    expect(userDataDirOf(argv)).toBe(first.profileDir)
    expect(userDataDirOf(argv)).toBe(profileDirFor(dir, 'proxy'))
    expect(argv).toContain('--proxy-server=http://127.0.0.1:7890')
    expect(headed.reused).toBe(false)
    // cookie 类持久化内容跟着走（profile 一个字都不删）
    expect(headed.profileDir).toBe(first.profileDir)
  })

  it('已经是目标模式 → 幂等复用，spawn 不再发生', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: '', headless: false, keepAliveMs: 0 })
    expect(captured.calls).toHaveLength(1)
    const again = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: '', headless: false, keepAliveMs: 0 })
    expect(captured.calls).toHaveLength(1)
    expect(again.reused).toBe(true)
  })

  it('有头实例在跑 + 默认请求 → 仍然复用接管态（不许把人工正在过的窗口杀掉，rc.9）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const headed = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', headless: false, keepAliveMs: 0 })
    expect(hasHeadlessFlag(captured.calls[0]!.args)).toBe(false)

    const again = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    expect(captured.calls).toHaveLength(1)
    expect(again.reused).toBe(true)
    expect(again.profileDir).toBe(headed.profileDir)
  })

  it('跨进程只剩磁盘记录时同样换模式（cookie 保留）', { timeout: 20000 }, async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    const first = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://127.0.0.1:7890', headless: true, keepAliveMs: 0 })
    await writeFile(path.join(first.profileDir, 'Cookies'), 'persisted-login-state', 'utf8')
    // 模拟另一个进程留下的池：把内存槽清掉，只留磁盘记录 + 仍应答的端点
    await shutdownAllQuickSearchChrome(dir).catch(() => {})
    // shutdown 会删状态文件，所以自己写回一份（pid 用当前进程，保证 isAlive）
    // pid 必须是「活着但很快会自己退出」的真进程：isAlive 通过，waitForPidGone 也不会卡住
    const { spawn } = await import('node:child_process')
    const dying = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 1200)'], { stdio: 'ignore' })
    captured.victims.push(dying)
    await writeFile(
      path.join(dir, 'search-chrome-proxy.json'),
      JSON.stringify({ pid: dying.pid, port: Number(new URL(first.wsUrl.replace('ws://', 'http://')).port), wsUrl: first.wsUrl, profileDir: first.profileDir, startedAt: Date.now(), proxy: 'http://127.0.0.1:7890', headless: true, successStreak: 0 }),
      'utf8',
    )
    const before = captured.calls.length
    const headed = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://127.0.0.1:7890', headless: false, keepAliveMs: 0 })
    expect(captured.calls.length).toBeGreaterThan(before)
    expect(hasHeadlessFlag(captured.calls[captured.calls.length - 1]!.args)).toBe(false)
    expect(headed.profileDir).toBe(first.profileDir)
    expect(await readFile(path.join(first.profileDir, 'Cookies'), 'utf8')).toBe('persisted-login-state')
  })
})
