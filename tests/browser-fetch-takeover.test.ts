// 1.20.0-rc.10 — task_1B.3：撞上人机验证 → 换有头窗口重试；`allowHeadedTakeover:false` 时只报 bot-wall。
//
// 断法：注入 `connect` 让 CDP 假客户端吐出 `hc.detected:true`（就是 HUMAN_CHECK_PROBE 的输出），
// 同时把 `spawn` 打桩看真实 argv。于是「有没有升级」这件事只有两个可观测证据：
//   ① spawn 被调用几次（1 = 没升级，2 = 杀旧建新一次）；
//   ② 第二次 argv 里有没有 `--headless`。
// 文案也断言：必须带 URL + 下一步指引，因为它是用户唯一能看到的东西。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createBrowserFetchService } from '../src/browser-fetch.ts'
import type { CdpClient } from '../src/worker/cdp-client.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  announce: { wsUrl: '' },
}))

/** 桩出来的假 Chrome 各自绑一个真的活进程当 pid —— 见 factory 里的注释。 */
const sleepers: ChildProcess[] = []

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  class FakeChild extends EventEmitter {
    pid = -1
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
      // ⚠ 假 Chrome 的 pid 必须是**真的活进程**：池的复用判据里有 `isAlive(record.pid)`，
      // 给一个不存在的号会让「复用」永远失败 → 每轮 attempt 都重起一个（测试就数出 3 次 spawn）。
      // 同一个真进程还要能被 kill，否则接管的 `waitForPidGone` 会白等满 5s。
      const sleeper = real.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      sleepers.push(sleeper)
      child.pid = sleeper.pid ?? -1
      child.kill = () => {
        child.killed = true
        try { sleeper.kill() } catch { /* already gone */ }
        return true
      }
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from(`DevTools listening on ${captured.announce.wsUrl}\n`))
      })
      return child
    },
  }
})

/** 假 CDP：走完 Target.createTarget / attach / navigate / evaluate，evaluate 回一个「有墙」的页面。 */
function makeWallCdp(): CdpClient & { evaluates: number } {
  const handlers = new Map<string, (params: unknown, sessionId?: string) => void>()
  const client = {
    evaluates: 0,
    call: async (method: string) => {
      if (method === 'Target.createTarget') return { targetId: 'T1' }
      if (method === 'Target.attachToTarget') return { sessionId: 'S1' }
      if (method === 'Page.navigate') {
        setTimeout(() => handlers.get('Page.loadEventFired')?.({}, 'S1'), 0)
        return {}
      }
      if (method === 'Runtime.evaluate') {
        client.evaluates++
        return {
          result: {
            value: {
              html: '<html><body>Verify you are human</body></html>',
              hc: { detected: true, kind: 'captcha' },
            },
          },
        }
      }
      return {}
    },
    on: (method: string, handler: (params: unknown, sessionId?: string) => void) => {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
  }
  return client as unknown as CdpClient & { evaluates: number }
}

const dirs: string[] = []
const servers: Server[] = []

beforeEach(() => {
  captured.calls.length = 0
})

afterEach(async () => {
  for (const child of sleepers.splice(0)) {
    try { child.kill() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  for (const server of servers.splice(0)) server.close()
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-wall-'))
  dirs.push(dir)
  return dir
}

async function fakeCdpHttp(): Promise<string> {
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

function serviceFor(dir: string, cdp: CdpClient) {
  return createBrowserFetchService({
    // null → 走 quickSearch 分支（ego-cli 真机上的常态）
    resolveEndpoint: async () => null,
    connect: async () => ({ client: cdp, close: () => {} }),
    stateDir: dir,
  } as Parameters<typeof createBrowserFetchService>[0])
}

describe('人机验证 → 有头接管（task_1B.3）', () => {
  it('allowHeadedTakeover:false → 不升级，只报 bot-wall（文案带 URL 与指引）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdpHttp()
    const cdp = makeWallCdp()

    const svc = serviceFor(dir, cdp)
    const res = await svc.fetchRenderedHtml({
      url: 'https://example.com/s?q=deepseek',
      quickSearch: true,
      quickSearchOptions: { slotKey: 'direct', allowHeadedTakeover: false, keepAliveMs: 0 },
    })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('bot-wall')
      expect(res.error.message).toContain('https://example.com/s?q=deepseek')
      expect(res.error.message).toContain('allowHeadedTakeover')
      expect(res.error.message).toContain('captcha')
    }
    // 只起了一次（首次），没有任何「杀旧建新」
    expect(captured.calls).toHaveLength(1)
    // 且首次就是无头的（1.20.0 起默认无头）
    expect(captured.calls[0]!.args).toContain('--headless=new')
  })

  it('默认允许接管 → 撞墙后换成有头窗口重试一次，argv 里不再有 --headless', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdpHttp()
    const cdp = makeWallCdp()

    const svc = serviceFor(dir, cdp)
    const res = await svc.fetchRenderedHtml({
      url: 'https://example.com/s?q=deepseek',
      quickSearch: true,
      quickSearchOptions: { slotKey: 'direct', keepAliveMs: 0 },
    })

    // 两次抓取都撞墙 → 最终仍是 bot-wall，但文案说的是「已换有头仍未通过」
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('bot-wall')
      expect(res.error.message).toContain('已换成有头窗口重试仍未通过')
    }

    // 两次 spawn：首次无头 + 接管重起的有头
    expect(captured.calls).toHaveLength(2)
    expect(captured.calls[0]!.args).toContain('--headless=new')
    expect(captured.calls[1]!.args.filter((arg) => arg.startsWith('--headless'))).toEqual([])
    // profile 是同一个（登录态不丢）
    const dirOf = (argv: string[]) => argv.find((arg) => arg.startsWith('--user-data-dir='))
    expect(dirOf(captured.calls[1]!.args)).toBe(dirOf(captured.calls[0]!.args))
    // 抓了两轮（升级后重试一次，不再连环升级）
    expect(cdp.evaluates).toBe(2)
  })
})
