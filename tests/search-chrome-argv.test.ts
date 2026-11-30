// 1.20.0-rc.6 — task_1.8：`ensureQuickSearchChrome` 必须把 `proxy` / `headless` **真的**送进 spawn。
//
// 怎么做到的：把 `node:child_process` 的 `spawn` 换掉，记录下 ensure 实际要起的 argv，
// 再按脚本回放一次 `DevTools listening on …`（这正是 watchDevtoolsUrl 期待的那一行）。
// 这样断的是「ensure → spawn 的实参」，不是「buildLaunchArgs 单独调用」，两个 rc 的证据不重叠：
// rc.5 证明参数组装对，本 rc 证明组装结果**接得上 spawn**、且 Record 落盘了 proxy。
//
// 为什么不真起进程：Chrome 参数不可能喂给一个假的可执行文件（Windows 的 .cmd 会把
// `--proxy-bypass-list=<-loopback>;…` 里的 `<`/`>` 当成重定向吞掉，Linux 侧又没有 .cmd）。
// 打桩在 spawn 这一层是唯一既跨平台又能看到真实 argv 的位置。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ensureQuickSearchChrome, statePathFor } from '../src/search-chrome.ts'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  /** 假 Chrome 要宣布的 ws 端点（由用例在起假 CDP 之后填）。 */
  announce: { wsUrl: '' },
}))

// 不 importOriginal：search-chrome 只从该模块取 `spawn`，只要把一个假的 spawn 装上就够了；
// 带上 importOriginal 反而会在 ESM 转换里撞上 `__vi_import_0__ before initialization`。
vi.mock('node:child_process', async () => {
  // 工厂是**先于**静态 import 执行的（vi.mock 被提升），所以这里绝不能引用文件顶部的
  // `EventEmitter` —— 那时它还在 TDZ 里，报的就是 `Cannot access '__vi_import_0__'`。
  const { EventEmitter } = await import('node:events')
  // 别的模块（launcher/env 探测）还要用真实的 execFile 等导出，只替换 spawn 一个。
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
      // 与真 Chrome 一样，端点是在启动后异步从 stderr 宣布的
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from(`DevTools listening on ${captured.announce.wsUrl}\n`))
      })
      return child
    },
  }
})

const dirs: string[] = []
const servers: Server[] = []

beforeEach(() => {
  captured.calls.length = 0
})

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-argv-'))
  dirs.push(dir)
  return dir
}

/** 假 CDP：只应答 /json/version，让 ensure 之后的探活/状态视图不炸。 */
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

describe('ensure → spawn 的 proxy/headless 传递（task_1.8）', () => {
  it("proxy 为空时 argv 里没有任何 --proxy-server", async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', headless: true, keepAliveMs: 0 })

    expect(captured.calls).toHaveLength(1)
    const argv = captured.calls[0]!.args
    expect(argv.filter((arg) => arg.startsWith('--proxy-server'))).toEqual([])
    expect(argv).toContain('--headless=new')
    // profile 也必须按槽隔离
    expect(argv.some((arg) => arg.startsWith('--user-data-dir=') && arg.includes('search-profile-direct'))).toBe(true)
  })

  it("proxy 有值时 argv 带上 --proxy-server 与受控 bypass", async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'proxy',
      proxy: 'http://127.0.0.1:7890',
      headless: true,
      keepAliveMs: 0,
    })

    const argv = captured.calls[0]!.args
    expect(argv).toContain('--proxy-server=http://127.0.0.1:7890')
    expect(argv.some((arg) => arg.startsWith('--proxy-bypass-list='))).toBe(true)
    expect(argv.some((arg) => arg.startsWith('--user-data-dir=') && arg.includes('search-profile-proxy'))).toBe(true)

    // 落盘的 Record 必须记住出口代理，否则下次复用校验无从比对
    const record = JSON.parse(await readFile(statePathFor(dir, 'proxy'), 'utf8')) as { proxy: string; profileDir: string }
    expect(record.proxy).toBe('http://127.0.0.1:7890')
    expect(record.profileDir).toContain('search-profile-proxy')
  })

  it('headless 缺省 → 默认**加** --headless=new（1.20.0 起默认无头，撞墙再有头接管）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })

    const argv = captured.calls[0]!.args
    expect(argv).toContain('--headless=new')
  })

  it('headless:false → 不加 --headless（1.18.0 老行为：一上来就有头）', async () => {
    const dir = await tempStateDir()
    captured.announce.wsUrl = await fakeCdp()

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', headless: false, keepAliveMs: 0 })

    const argv = captured.calls[0]!.args
    expect(argv.filter((arg) => arg.startsWith('--headless'))).toEqual([])
  })
})
