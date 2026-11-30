// 1.20.0-rc.9 — task_1B.2：`headless` 必须**落盘**，状态视图必须给三态。
//
// 为什么落盘是硬要求：跨进程看状态时「内存池里没有」不能推断成「有头」——接管态是
// 1B 的一等状态。所以 `Record.headless` 写进状态文件，读回时 1.18.0 的老记录（没有该
// 字段）按当时的默认解析成 `false`（有头），不是 `true`。
//
// 三态：`headless` / `headed-takeover` / `stopped`。前两者只能由**实例的实际启动模式**
// 决定（不信本次请求参数），第三者由 `quickSearchSlotStatus` 覆盖（池视图的 `slots`
// 契约是「只列在跑的槽」，rc.4 单测钉着这条，不在这里改）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureQuickSearchChrome,
  escalateQuickSearchChromeToHeaded,
  quickSearchChromeStatus,
  quickSearchSlotStatus,
  profileDirFor,
  shutdownAllQuickSearchChrome,
  statePathFor,
  type ChromeSlotKey,
} from '../src/search-chrome.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  announce: { wsUrl: '' },
  /** 假 Chrome 用的「活着的」pid：状态视图只认活 pid，死的不进 slots。 */
  fakePid: 404_404,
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

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-state-'))
  dirs.push(dir)
  currentDir = dir
  return dir
}

/** 真跑一个 `node -e setInterval` 当「活着的 Chrome pid」，顺手设为假 Chrome 的 pid。 */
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

/** 落一条记录。`headless === undefined` → **不写该字段**，模拟 1.18.0 的老状态文件。 */
async function seedRecord(
  dir: string,
  slot: ChromeSlotKey,
  headless: boolean | undefined,
): Promise<{ pid: number; profileDir: string }> {
  const wsUrl = await fakeCdp()
  const pid = await livePid()
  const profileDir = profileDirFor(dir, slot)
  const record: Record<string, unknown> = {
    pid,
    port: Number(new URL(wsUrl.replace('ws://', 'http://')).port),
    wsUrl,
    profileDir,
    startedAt: Date.now(),
    proxy: '',
  }
  if (headless !== undefined) record.headless = headless
  await writeFile(statePathFor(dir, slot), JSON.stringify(record, null, 2), 'utf8')
  return { pid, profileDir }
}

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

describe('Record.headless 落盘 + 三态（task_1B.2）', () => {
  it("无头实例 → 状态文件 headless:true，状态视图 state='headless'", async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()
    await livePid()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: true, keepAliveMs: 0 })

    const record = JSON.parse(await readFile(statePathFor(dir, 'direct'), 'utf8')) as { headless: boolean }
    expect(record.headless).toBe(true)

    const pool = quickSearchChromeStatus(dir)
    expect(pool.slots).toHaveLength(1)
    expect(pool.slots[0]).toMatchObject({ key: 'direct', running: true, state: 'headless', headless: true })
  })

  it("有头实例 → headless:false，state='headed-takeover'", async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()
    await livePid()

    // 1.20.0 起默认无头，这里显式 headless:false（= 1.18.0 的老行为：一上来就有头）
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: false, keepAliveMs: 0 })

    const record = JSON.parse(await readFile(statePathFor(dir, 'direct'), 'utf8')) as { headless: boolean }
    expect(record.headless).toBe(false)

    const status = await quickSearchSlotStatus(dir, 'direct')
    expect(status).toMatchObject({ running: true, state: 'headed-takeover', headless: false })
  })

  it('1.18.0 老记录没有 headless 字段 → 按「有头」解析，且复用时不按请求参数篡改', async () => {
    const dir = await tempStateDir()
    const seeded = await seedRecord(dir, 'proxy', undefined)

    // 请求方说「我要无头」，但记录里的那个进程是有头的：如实报 headed-takeover
    const endpoint = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', headless: true, keepAliveMs: 0 })
    expect(endpoint.reused).toBe(true)
    expect(endpoint.pid).toBe(seeded.pid)
    // 复用不该重起（重起会丢掉已过验证码的会话）
    expect(captured.calls).toHaveLength(0)

    const status = await quickSearchSlotStatus(dir, 'proxy')
    expect(status.state).toBe('headed-takeover')
    expect(status.headless).toBe(false)
  })

  it("死掉的槽 → state='stopped'，且仍报得出它曾经的 profile/pid", async () => {
    const dir = await tempStateDir()
    const seeded = await seedRecord(dir, 'direct', true)

    // 先让它进内存（走复用）
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', keepAliveMs: 0 })
    expect(quickSearchChromeStatus(dir).slots).toHaveLength(1)

    try { process.kill(seeded.pid) } catch { /* ignore */ }
    const deadline = Date.now() + 5000
    while (isPidAlive(seeded.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    expect(isPidAlive(seeded.pid)).toBe(false)
    // 池视图契约不变：死掉的槽不出现在 slots 里
    expect(quickSearchChromeStatus(dir)).toEqual({ running: false, slots: [] })

    const status = await quickSearchSlotStatus(dir, 'direct')
    expect(status).toMatchObject({ running: false, state: 'stopped', pid: seeded.pid, profileDir: seeded.profileDir })
  })

  it('接管之后 headless 落盘翻成 false（状态文件与实例一致）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()
    await livePid()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', headless: true, keepAliveMs: 0 })

    // 重起那次用一个新活 pid 冒充「接管的那个窗口」
    await livePid()
    const result = await escalateQuickSearchChromeToHeaded(dir, 'direct', { keepAliveMs: 0, timeoutMs: 200 })
    expect(result.ok).toBe(true)

    const record = JSON.parse(await readFile(statePathFor(dir, 'direct'), 'utf8')) as { headless: boolean; pid: number }
    expect(record.headless).toBe(false)
    expect(record.pid).toBe(captured.fakePid)

    const status = await quickSearchSlotStatus(dir, 'direct')
    expect(status.state).toBe('headed-takeover')
  })
})
