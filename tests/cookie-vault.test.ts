import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyFileMode, emptyVault, getCookiesForDomain, isExpired, listDomains, purgeExpired, readVault, removeDomain, upsertCookies, vaultPaths, writeVault, VAULT_VERSION, type VaultCookie } from '../src/cookie-vault.ts'

/**
 * F3 storage contract (plan browser-cookie-proxy rc.2): the vault is a file we
 * must be able to trust after a crash, a hand edit, or a half-written rename.
 *
 * Every case below runs in a fresh temp dir — nothing here touches the real
 * ego state dir.
 */

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'cookie-vault-'))
}

function cookie(over: Partial<VaultCookie> = {}): VaultCookie {
  return {
    name: 'sid',
    value: 'v-secret',
    domain: '.example.com',
    path: '/',
    capturedAt: 1_700_000_000,
    ...over,
  }
}

function vaultOf(cookies: VaultCookie[]) {
  return { version: VAULT_VERSION as 1, domains: { 'example.com': { domain: '.example.com', cookies, updatedAt: 1 } } }
}

describe('readVault tolerates every bad state', () => {
  it('missing file reads as an empty vault', async () => {
    const dir = tempDir()
    const vault = await readVault(dir)
    expect(vault).toEqual(emptyVault())
  })

  it('empty file reads as an empty vault', async () => {
    const dir = tempDir()
    writeFileSync(vaultPaths(dir).file, '   \n', 'utf8')
    expect(await readVault(dir)).toEqual(emptyVault())
  })

  it('corrupt JSON reads as an empty vault instead of throwing', async () => {
    const dir = tempDir()
    writeFileSync(vaultPaths(dir).file, '{"domains": {', 'utf8')
    expect(await readVault(dir)).toEqual(emptyVault())
  })

  it('drops cookie entries that cannot be trusted', async () => {
    const dir = tempDir()
    writeFileSync(vaultPaths(dir).file, JSON.stringify({
      version: 1,
      domains: {
        'example.com': {
          domain: '.example.com',
          updatedAt: 1,
          cookies: [cookie(), { name: 'no-domain', value: 'x' }, { name: 'no-value', domain: '.example.com' }, 'nope'],
        },
      },
    }), 'utf8')
    const vault = await readVault(dir)
    expect(vault.domains['example.com']!.cookies.map((c) => c.name)).toEqual(['sid'])
  })
})

describe('writeVault is atomic and leaves a usable .bak', () => {
  it('round-trips a vault', async () => {
    const dir = tempDir()
    await writeVault(vaultOf([cookie()]), dir)
    const back = await readVault(dir)
    expect(back.domains['example.com']!.cookies[0]).toMatchObject({ name: 'sid', value: 'v-secret', domain: '.example.com' })
  })

  it('keeps the previous snapshot as .bak and never leaves .tmp behind', async () => {
    const dir = tempDir()
    const paths = vaultPaths(dir)
    await writeVault(vaultOf([cookie({ value: 'first' })]), dir)
    await writeVault(vaultOf([cookie({ value: 'second' })]), dir)

    expect(existsSync(paths.tmp)).toBe(false)
    expect(existsSync(paths.bak)).toBe(true)
    expect(readFileSync(paths.bak, 'utf8')).toContain('first')
    expect(readFileSync(paths.file, 'utf8')).toContain('second')
  })

  it('falls back to .bak when the main file is destroyed', async () => {
    const dir = tempDir()
    await writeVault(vaultOf([cookie({ value: 'survivor' })]), dir)
    await writeVault(vaultOf([cookie({ value: 'latest' })]), dir)
    writeFileSync(vaultPaths(dir).file, 'not json at all', 'utf8')

    const recovered = await readVault(dir)
    expect(recovered.domains['example.com']!.cookies[0]!.value).toBe('survivor')
  })
})

describe('upsertCookies merges by name + domain + path', () => {
  it('replaces the same key instead of appending a duplicate', async () => {
    const dir = tempDir()
    await upsertCookies([cookie({ value: 'one' })], dir)
    const second = await upsertCookies([cookie({ value: 'two' })], dir)

    expect(second).toEqual({ added: 0, replaced: 1, skipped: 0 })
    const back = await readVault(dir)
    const held = back.domains['example.com']!.cookies
    expect(held).toHaveLength(1)
    expect(held[0]!.value).toBe('two')
  })

  it('treats a different path as a second cookie', async () => {
    const dir = tempDir()
    await upsertCookies([cookie({ path: '/' })], dir)
    const second = await upsertCookies([cookie({ path: '/api' })], dir)

    expect(second).toEqual({ added: 1, replaced: 0, skipped: 0 })
    expect((await readVault(dir)).domains['example.com']!.cookies).toHaveLength(2)
  })

  it('counts invalid cookies as skipped and writes nothing when all are invalid', async () => {
    const dir = tempDir()
    const result = await upsertCookies([{ name: '', value: 'x', domain: '.a.com', path: '/', capturedAt: 1 }], dir)

    expect(result).toEqual({ added: 0, replaced: 0, skipped: 1 })
    expect(existsSync(vaultPaths(dir).file)).toBe(false)
  })

  it('keeps one bucket per host across dotted and plain domains', async () => {
    const dir = tempDir()
    await upsertCookies([cookie({ name: 'a', domain: '.example.com' })], dir)
    await upsertCookies([cookie({ name: 'b', domain: 'example.com' })], dir)

    const keys = Object.keys((await readVault(dir)).domains)
    expect(keys).toEqual(['example.com'])
  })
})

describe('getCookiesForDomain matches subdomains and filters expiry', () => {
  const NOW = 1_700_000_500

  it('answers for the dotted host, the bare host and any subdomain', async () => {
    const dir = tempDir()
    await upsertCookies([
      cookie({ name: 'dotted', domain: '.example.com' }),
      cookie({ name: 'sub', domain: 'www.example.com' }),
      cookie({ name: 'other', domain: '.other.com' }),
    ], dir)

    const names = (await getCookiesForDomain('example.com', dir, NOW)).map((c) => c.name).sort()
    expect(names).toEqual(['dotted', 'sub'])
    expect(await getCookiesForDomain('other.com', dir, NOW)).toHaveLength(1)
    expect(await getCookiesForDomain('notexample.com', dir, NOW)).toEqual([])
  })

  it('skips expired cookies but keeps session cookies', async () => {
    const dir = tempDir()
    await upsertCookies([
      cookie({ name: 'expired', expires: NOW - 1 }),
      cookie({ name: 'live', expires: NOW + 60 }),
      cookie({ name: 'session' }),
    ], dir)

    const names = (await getCookiesForDomain('example.com', dir, NOW)).map((c) => c.name).sort()
    expect(names).toEqual(['live', 'session'])
  })

  it('treats only a positive past epoch as expired', () => {
    expect(isExpired(cookie({ expires: NOW - 1 }), NOW)).toBe(true)
    expect(isExpired(cookie({ expires: NOW + 1 }), NOW)).toBe(false)
    expect(isExpired(cookie({ expires: 0 }), NOW)).toBe(false)
    expect(isExpired(cookie(), NOW)).toBe(false)
  })

  it('answers nothing for an empty domain', async () => {
    const dir = tempDir()
    await upsertCookies([cookie()], dir)
    expect(await getCookiesForDomain('  ', dir, NOW)).toEqual([])
  })
})

describe('purge / remove / list', () => {
  const NOW = 1_700_000_500

  it('purges expired cookies and drops the buckets they emptied', async () => {
    const dir = tempDir()
    await upsertCookies([
      cookie({ name: 'gone', expires: NOW - 10 }),
      cookie({ name: 'kept', expires: NOW + 10 }),
      cookie({ name: 'other', domain: '.other.com', expires: NOW - 10 }),
    ], dir)

    expect(await purgeExpired(dir, NOW)).toEqual({ removed: 2 })
    const vault = await readVault(dir)
    expect(Object.keys(vault.domains)).toEqual(['example.com'])
    expect(vault.domains['example.com']!.cookies.map((c) => c.name)).toEqual(['kept'])
  })

  it('removes a domain bucket and reports whether it existed', async () => {
    const dir = tempDir()
    await upsertCookies([cookie()], dir)

    expect(await removeDomain('.Example.com', dir)).toBe(true)
    expect(await removeDomain('example.com', dir)).toBe(false)
    expect(await listDomains(dir)).toEqual([])
  })

  it('lists counts and snapshot ages per domain without any value', async () => {
    const dir = tempDir()
    await upsertCookies([
      cookie({ name: 'a', capturedAt: 100 }),
      cookie({ name: 'b', capturedAt: 300 }),
      cookie({ name: 'c', domain: '.other.com', capturedAt: 200 }),
    ], dir)

    const rows = await listDomains(dir)
    expect(rows).toEqual([
      { domain: '.example.com', count: 2, oldest: 100, newest: 300 },
      { domain: '.other.com', count: 1, oldest: 200, newest: 200 },
    ])
    expect(JSON.stringify(rows)).not.toContain('v-secret')
  })
})

describe('vault file mode', () => {
  it('is a no-op on win32 but keeps the file usable', async () => {
    const dir = tempDir()
    await writeVault(vaultOf([cookie()]), dir)
    const file = vaultPaths(dir).file

    expect(() => applyFileMode(file, 'win32')).not.toThrow()
    expect((await readVault(dir)).domains['example.com']!.cookies).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('tightens the POSIX mode to 0600', async () => {
    const dir = tempDir()
    await writeVault(vaultOf([cookie()]), dir)
    expect(statSync(vaultPaths(dir).file).mode & 0o777).toBe(0o600)
  })
})

