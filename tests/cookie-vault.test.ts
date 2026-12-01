import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { emptyVault, readVault, vaultPaths, writeVault, VAULT_VERSION, type VaultCookie } from '../src/cookie-vault.ts'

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
