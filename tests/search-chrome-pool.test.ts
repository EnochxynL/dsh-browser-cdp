// 1.20.0-rc.1 — quick-search 实例池地基（task_1.1 + 1.2 + 1.3）
//
// 全部用例都不需要真 Chrome：
//  - 路径 / sanitize 是纯函数；
//  - 复用判据用**本地假 CDP 端点**（真 HTTP server 应答 /json/version）+ 一个可控的
//    替身进程 pid 伪造「活着且应答」的落盘记录，所以走的是真的复用分支，不是打桩；
//    ⚠ 替身不能用 `process.pid`：复用走 shutdown 时会 `process.kill(pid)`，
//    拿自己当 pid 会把 vitest worker 打死（表现为 `ERR_IPC_CHANNEL_CLOSED`）。
//  - 重启分支用**不存在的 chromePath**：spawn 立刻 ENOENT 失败，于是 ensure 以
//    「failed to spawn」失败——这正好证明它**没有复用**（复用会直接 resolved）。
//    spawn 失败只发 error 不发 exit，所以 watchDevtoolsUrl 必须接 error，否则会白等 20s。
import { describe, it, expect, afterAll, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureQuickSearchChrome,
  profileDirFor,
  quickSearchChromeStatus,
  sanitize,
  shutdownQuickSearchChrome,
  statePathFor,
} from '../src/search-chrome.ts'

const dirs: string[] = []
const servers: Server[] = []
const sleepers: ChildProcess[] = []

/** 一个真的活着、可以被随便 kill 的替身进程，充当「落盘记录里的 pid」。 */
async function fakeAlivePid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  sleepers.push(child)
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  return child.pid ?? -1
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await shutdownQuickSearchChrome(dir).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

afterAll(() => {
  for (const server of servers.splice(0)) server.close()
  for (const child of sleepers.splice(0)) {
    try { child.kill() } catch { /* already gone */ }
  }
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-pool-'))
  dirs.push(dir)
  return dir
}

/** 假 CDP：只应答 /json/version，返回一个可解析的 webSocketDebuggerUrl。 */
async function fakeCdp(): Promise<{ wsUrl: string; port: number }> {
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
  return { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`, port }
}

/** 落一条「pid 活着 + 端点应答 + 指定代理」的磁盘记录，用来喂复用分支。 */
async function seedRecord(dir: string, slot: 'direct' | 'proxy', proxy: string): Promise<{ wsUrl: string; pid: number }> {
  const { wsUrl, port } = await fakeCdp()
  const pid = await fakeAlivePid()
  const record = {
    pid, // 活着的替身进程：isAlive 必为真，且被误杀也不影响测试进程
    port,
    wsUrl,
    profileDir: profileDirFor(dir, slot),
    startedAt: Date.now(),
    proxy,
  }
  await writeFile(statePathFor(dir, slot), JSON.stringify(record, null, 2), 'utf8')
  return { wsUrl, pid }
}

const NO_SUCH_CHROME = path.join(tmpdir(), 'qs-pool-no-such-chrome-binary.exe')

/** 重启分支的确定性失败：spawn ENOENT。 */
const SPAWN_FAILED = /failed to spawn|did not announce|exited before announcing/i

const fileExists = async (file: string): Promise<boolean> => {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

describe('sanitize — 槽键防路径穿越（task_1.2）', () => {
  it('engine:BRAVE/x 只剩合法字符', () => {
    const out = sanitize('engine:BRAVE/x')
    expect(out).toMatch(/^[a-z0-9_-]+$/)
    expect(out).toBe('engine-brave-x')
  })

  it('穿越片段不会留下分隔符或点', () => {
    const out = sanitize('../../etc/passwd')
    expect(out).toMatch(/^[a-z0-9_-]+$/)
    expect(out).not.toContain('/')
    expect(out).not.toContain('.')
    expect(out).not.toContain('\\')
  })

  it('空键退化为固定值，不产生空文件名', () => {
    expect(sanitize('   ')).toBe('slot')
  })
})

describe('按槽路径隔离（task_1.2）', () => {
  it('direct 与 proxy 的状态文件/profile 目录都不同', () => {
    const dir = 'C:\\state-for-test'
    expect(statePathFor(dir, 'direct')).not.toBe(statePathFor(dir, 'proxy'))
    expect(profileDirFor(dir, 'direct')).not.toBe(profileDirFor(dir, 'proxy'))
    expect(path.basename(statePathFor(dir, 'direct'))).toBe('search-chrome-direct.json')
    expect(path.basename(statePathFor(dir, 'proxy'))).toBe('search-chrome-proxy.json')
    expect(path.basename(profileDirFor(dir, 'proxy'))).toBe('search-profile-proxy')
  })

  it('engine:<id> 键落在带 sanitize 的名字上', () => {
    expect(path.basename(statePathFor(undefined, 'engine:BRAVE/x'))).toBe('search-chrome-engine-brave-x.json')
  })
})

describe('复用校验含出口代理（task_1.3）', () => {
  it('pid 活 + CDP 应答 + 代理一致 → 复用', async () => {
    const dir = await tempStateDir()
    const { wsUrl, pid } = await seedRecord(dir, 'direct', 'http://a.example:1')

    const ep = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: 'http://a.example:1', keepAliveMs: 0 })

    expect(ep.reused).toBe(true)
    expect(ep.pid).toBe(pid)
    expect(ep.wsUrl).toBe(wsUrl)
    expect(quickSearchChromeStatus(dir)).toMatchObject({ running: true, pid })
  })

  it('代理变了 → 不复用，杀旧建新（旧状态文件被清）', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', 'http://a.example:1')

    // 先让 'direct' 槽进内存（走复用分支）
    const first = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: 'http://a.example:1', keepAliveMs: 0 })
    expect(first.reused).toBe(true)

    // 同槽换代理：必须重建。chromePath 用 node 冒充，Chrome 参数会让它立刻退出，
    // 于是 ensure 以「未宣布端点」失败 —— 若它错误地复用了旧实例，这里会 resolved。
    await expect(
      ensureQuickSearchChrome({
        stateDir: dir,
        slotKey: 'direct',
        proxy: 'http://b.example:2',
        chromePath: NO_SUCH_CHROME,
        keepAliveMs: 0,
      }),
    ).rejects.toThrow(SPAWN_FAILED)

    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(false)
    expect(quickSearchChromeStatus(dir).running).toBe(false)
  })

  it('磁盘记录代理不一致时也不复用', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', 'http://a.example:1')

    // 不预热内存槽：直接用不同代理取用，走磁盘判据
    await expect(
      ensureQuickSearchChrome({
        stateDir: dir,
        slotKey: 'direct',
        proxy: 'http://c.example:3',
        chromePath: NO_SUCH_CHROME,
        keepAliveMs: 0,
      }),
    ).rejects.toThrow(SPAWN_FAILED)
  })

  it('direct 槽的记录不会被 proxy 槽认领（槽彼此隔离）', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', '')

    await expect(
      ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', chromePath: NO_SUCH_CHROME, keepAliveMs: 0 }),
    ).rejects.toThrow(SPAWN_FAILED)

    // 关不存在的 proxy 槽不应影响 direct 槽的落盘记录
    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(true)
  })
})

describe('shutdownQuickSearchChrome 语义保持（1.18.0 兼容）', () => {
  it('只清 direct 槽，proxy 槽的状态文件留着', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', '')
    await seedRecord(dir, 'proxy', 'http://p.example:9')

    await shutdownQuickSearchChrome(dir)

    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(false)
    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(true)
  })
})

/**
 * 1.20.0-rc.2 — task_1.4：空闲自毁**按槽**计时。
 *
 * 真定时器 + 短 keepAlive（150ms），不搞 fake timer：`shutdownSlot` 是 async（要 rm 状态文件），
 * 假时钟管不到 fsp 的微任务，测出来的「已关闭」会早一拍。
 */
describe('按槽空闲计时（task_1.4）', () => {
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
  }

  it('两槽不同 keepAlive：先到期的只关自己', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    const proxy = await seedRecord(dir, 'proxy', 'http://p.example:9')

    const a = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 150 })
    const b = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'proxy',
      proxy: 'http://p.example:9',
      keepAliveMs: 5_000,
    })
    expect(a.reused).toBe(true)
    expect(b.reused).toBe(true)

    // 直连槽到期自毁；状态文件必须从**这个** stateDir 消失（不是默认目录）
    await waitUntil(async () => !(await fileExists(statePathFor(dir, 'direct'))))

    expect(isPidAlive(direct.pid)).toBe(false)
    // 代理槽一根汗毛都不能少：文件在、进程在
    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(true)
    expect(isPidAlive(proxy.pid)).toBe(true)
  })

  it('keepAliveMs<=0 表示不自动关', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')

    const ep = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    expect(ep.reused).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isPidAlive(direct.pid)).toBe(true)
    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(true)
  })
})
