// 1.20.0-rc.11 — task_1B.4：接管态必须**回落**。
//
// 有头窗口是「人过验证码」的临时手段，不是常态：连续成功 N 次（默认 3）说明那一关已经过去
// （profile 里已经有放行 cookie），就该切回无头继续跑——省资源，也别把自动化指纹一直挂在
// 用户桌面上。另一条回落路径是**空闲自毁**：有头实例闲着没人用，计时到点连进程带状态文件
// 一起收掉，下次按默认（无头）重起。
//
// 两条路径的硬指标相同：**profile 目录逐字符不变、Cookies 一个字节都没丢**。所以断言就在
// argv（`--headless` / `--user-data-dir`）和 profile 里的文件上，不真起 Chrome。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureQuickSearchChrome,
  noteQuickSearchSuccess,
  quickSearchChromeStatus,
  quickSearchSlotStatus,
  revertQuickSearchChromeToHeadless,
  profileDirFor,
  shutdownAllQuickSearchChrome,
  statePathFor,
  type ChromeSlotKey,
} from '../src/search-chrome.ts'
import { createBrowserFetchService } from '../src/browser-fetch.ts'
import type { CdpClient } from '../src/worker/cdp-client.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  announce: { wsUrl: '' },
  /** 假 Chrome 用的「活着的」pid（`isAlive` 只认活 pid）。 */
  fakePid: 505_505,
}))

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  class FakeChild extends EventEmitter {
    pid = captured.fakePid
    stderr = new EventEmitter()
    stdout = new EventEmitter()
    stdin = null
    killed = false
    kill(): boolean {
      this.killed = true
      // 假 Chrome 的 pid 是真的替身进程 → kill 必须真的杀掉它，否则 `waitForPidGone`
      // 会白等满整个超时（回落路径每次都走这一步）。
      try { process.kill(this.pid) } catch { /* already gone */ }
      return true
    }
  }
  return {
    ...real,
    // 本文件既要「假 Chrome」，又要真的起替身进程（`node -e setInterval`）当活 pid：
    // 用 command 分流——node 走真 spawn，其余当 Chrome 打桩。
    spawn: (command: string, args: string[], options?: unknown) => {
      if (command === process.execPath) {
        return (real.spawn as unknown as typeof import('node:child_process').spawn)(
          command,
          args,
          options as Parameters<typeof import('node:child_process').spawn>[2],
        )
      }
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
const sleepers: ChildProcess[] = []
let currentDir = ''

beforeEach(() => {
  captured.calls.length = 0
})

afterEach(async () => {
  for (const child of sleepers.splice(0)) {
    try { child.kill() } catch { /* ignore */ }
  }
  if (currentDir !== '') await shutdownAllQuickSearchChrome(currentDir).catch(() => {})
  currentDir = ''
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  for (const server of servers.splice(0)) server.close()
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-revert-'))
  dirs.push(dir)
  currentDir = dir
  return dir
}

/** 起一个真的 `node -e setInterval` 当「活着的 Chrome pid」，并设为下一个假 Chrome 的 pid。 */
async function livePid(): Promise<number> {
  const child = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  sleepers.push(child)
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  captured.fakePid = child.pid ?? -1
  return captured.fakePid
}

async function readState(dir: string, slot: ChromeSlotKey): Promise<{ headless: boolean; successStreak: number; pid: number; profileDir: string }> {
  return JSON.parse(await readFile(statePathFor(dir, slot), 'utf8')) as {
    headless: boolean
    successStreak: number
    pid: number
    profileDir: string
  }
}

/** 往 profile 里塞一个假 cookie 文件，当做「人工过验证码后攒下的登录/放行状态」。 */
async function seedCookies(profileDir: string): Promise<string> {
  await mkdir(profileDir, { recursive: true })
  const content = 'fake-cookie-jar-after-captcha'
  await writeFile(path.join(profileDir, 'Cookies'), content, 'utf8')
  return content
}

const userDataDirOf = (argv: string[]): string | undefined => argv.find((arg) => arg.startsWith('--user-data-dir='))

/**
 * 真起一个 `/json/version` 应答器。
 *
 * ⚠ 池的复用判据里有一条 `endpointAnswers(wsUrl)`——给个不该应答的端口，`ensure` 会认定
 * 「这个实例已经死了」，于是**杀掉重建**（默认无头），后面的断言就全错了（第一版这里写成
 * `ws://127.0.0.1:1/...`，看到的正是「有头槽被当成死的换成了无头」，计数当然是 0）。
 */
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

/** 假 CDP：页面正常（没有墙），用来证明「成功」这件事真的喂给了回落计数。 */
function makeOkCdp(): CdpClient {
  const handlers = new Map<string, (params: unknown, sessionId?: string) => void>()
  const client = {
    call: async (method: string) => {
      if (method === 'Target.createTarget') return { targetId: 'T1' }
      if (method === 'Target.attachToTarget') return { sessionId: 'S1' }
      if (method === 'Page.navigate') {
        setTimeout(() => handlers.get('Page.loadEventFired')?.({}, 'S1'), 0)
        return {}
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { html: '<html><body>results</body></html>', hc: { detected: false, kind: null } } } }
      }
      return {}
    },
    on: (method: string, handler: (params: unknown, sessionId?: string) => void) => {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
  }
  return client as unknown as CdpClient
}

describe('接管态回落（task_1B.4）', () => {
  it('连续 3 次成功 → 切回无头，profile 逐字符不变、Cookies 不丢', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = 'ws://127.0.0.1:1/devtools/browser/fake'
    await livePid()

    // 一上来就是有头（= 接管态：模拟「刚刚人过完验证码」）
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: false, keepAliveMs: 0 })
    expect(captured.calls).toHaveLength(1)
    const profileDir = profileDirFor(dir, 'direct')
    const cookies = await seedCookies(profileDir)
    const headedPid = captured.fakePid

    await livePid() // 回落重起后的新实例用这个号
    const again = captured.fakePid

    const first = await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(first).toMatchObject({ ok: true, reverted: false, successStreak: 1, headless: false })
    const second = await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(second).toMatchObject({ ok: true, reverted: false, successStreak: 2, headless: false })
    // 还没到阈值：不该有任何重起
    expect(captured.calls).toHaveLength(1)

    const third = await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(third).toMatchObject({ ok: true, reverted: true, successStreak: 0, headless: true, profileDir })

    // 重起一次：无头 + 同一 profile
    expect(captured.calls).toHaveLength(2)
    expect(captured.calls[1]!.args).toContain('--headless=new')
    expect(userDataDirOf(captured.calls[1]!.args)).toBe(userDataDirOf(captured.calls[0]!.args))

    const record = await readState(dir, 'direct')
    expect(record.headless).toBe(true)
    expect(record.successStreak).toBe(0)
    expect(record.pid).toBe(again)
    expect(record.pid).not.toBe(headedPid)
    // 回落不是重建：profile 原样，cookie 一个字节没动
    expect(record.profileDir).toBe(profileDir)
    expect(await readFile(path.join(profileDir, 'Cookies'), 'utf8')).toBe(cookies)

    const status = await quickSearchSlotStatus(dir, 'direct')
    expect(status).toMatchObject({ running: true, state: 'headless', headless: true, successStreak: 0 })
  })

  it('成功计数落盘（doctor 能看到「还差几次」），且无头槽永不计数', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = 'ws://127.0.0.1:1/devtools/browser/fake'
    await livePid()
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: false, keepAliveMs: 0 })

    await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })

    expect((await readState(dir, 'direct')).successStreak).toBe(2)
    expect(quickSearchChromeStatus(dir).slots[0]).toMatchObject({ successStreak: 2, headless: false })

    // 切到无头槽：计数没有意义（回落目标已达成），不写盘也不重起
    await shutdownAllQuickSearchChrome(dir)
    await livePid()
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: true, keepAliveMs: 0 })
    const callsBefore = captured.calls.length
    const noted = await noteQuickSearchSuccess(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(noted).toMatchObject({ ok: true, reverted: false, successStreak: 0, headless: true })
    expect(captured.calls).toHaveLength(callsBefore)
    expect((await readState(dir, 'direct')).successStreak).toBe(0)
  })

  it('空闲自毁也是一条回落：下次按无头起，profile 与 Cookies 保留', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = 'ws://127.0.0.1:1/devtools/browser/fake'
    await livePid()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: false, keepAliveMs: 150 })
    const profileDir = profileDirFor(dir, 'direct')
    const cookies = await seedCookies(profileDir)

    // 等空闲自毁：进程与状态文件一起收掉
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const status = await quickSearchSlotStatus(dir, 'direct')
      if (status.running === false) break
      await sleep(50)
    }
    expect((await quickSearchSlotStatus(dir, 'direct')).state).toBe('stopped')

    await livePid()
    const next = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', reuse: true, keepAliveMs: 0 })
    expect(next.reused).toBe(false)
    expect(captured.calls).toHaveLength(2)
    expect(captured.calls[1]!.args).toContain('--headless=new')
    expect(userDataDirOf(captured.calls[1]!.args)).toBe(userDataDirOf(captured.calls[0]!.args))
    expect((await readState(dir, 'direct')).profileDir).toBe(profileDir)
    expect(await readFile(path.join(profileDir, 'Cookies'), 'utf8')).toBe(cookies)
  })

  it('已经是无头 → 幂等不重起；槽不存在 → slot-not-running 且不抛', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = 'ws://127.0.0.1:1/devtools/browser/fake'
    await livePid()
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: true, keepAliveMs: 0 })

    const idempotent = await revertQuickSearchChromeToHeadless(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(idempotent).toMatchObject({ ok: true, reverted: false, headless: true })
    expect(captured.calls).toHaveLength(1)

    const missing = await revertQuickSearchChromeToHeadless(dir, 'proxy', { keepAliveMs: 0, timeoutMs: 200 })
    expect(missing).toMatchObject({ ok: false, reverted: false, reason: 'slot-not-running' })
    expect((await noteQuickSearchSuccess(dir, 'proxy', { timeoutMs: 200 })).ok).toBe(false)
    expect(captured.calls).toHaveLength(1)
  })

  it('browser-fetch 抓成功后自动喂计数（回落逻辑真的有调用方，不会被 tree-shaking 摇掉）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdpHttp()
    await livePid()
    // 先摆一个有头的槽（= 刚接管完），再让 browser-fetch 成功一次
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: false, keepAliveMs: 0 })

    const svc = createBrowserFetchService({
      resolveEndpoint: async () => null,
      connect: async () => ({ client: makeOkCdp(), close: () => {} }),
      stateDir: dir,
    })
    const res = await svc.fetchRenderedHtml({
      url: 'https://example.com/s?q=deepseek',
      quickSearch: true,
      quickSearchOptions: { slotKey: 'direct', keepAliveMs: 0 },
    })
    expect(res.ok).toBe(true)
    expect((await readState(dir, 'direct')).successStreak).toBe(1)
  })
})
