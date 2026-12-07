/**
 * Version-literal guard for issue #26.
 *
 * The panel footer, the log line and the `/api/bcdp/hello` build handshake all
 * read a *literal* build id. When a bump misses one of them, client and host
 * compare the same stale constant: `matches` stays true, `location.reload()`
 * never fires, and an upgraded user keeps running the old bundle. Both 1.27.1
 * to 1.27.3 shipped that way.
 *
 * The literals are written by two different tools — `scripts/bump.mjs` for the
 * manifests plus `CLIENT_BUILD`, `_tools/star-row/sync.mjs` for the generated
 * star-row copy — so "the tool ran" is not the invariant. Equality with
 * `package.json.version` is: revert any single bump and this suite goes red.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { CLIENT_BUILD } from '../src/client/build'

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

const pkg = JSON.parse(read('package.json')) as { version: string }
const version = pkg.version

describe('version literals agree with package.json', () => {
  it('package.json carries a plain semver version', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  })

  it('dsh-plugin.json version', () => {
    const manifest = JSON.parse(read('dsh-plugin.json')) as { version: string }
    expect(manifest.version).toBe(version)
  })

  it('CLIENT_BUILD in src/client/build.ts', () => {
    expect(CLIENT_BUILD).toBe(version)
    // The source literal too: an updated src with a stale text is what the host
    // handshake would actually compare against in a repack.
    expect(read('src/client/build.ts')).toContain(`export const CLIENT_BUILD = '${version}'`)
  })

  it('STAR_VERSION in the generated star-row copy', () => {
    const source = read('src/client/star-row-copy.ts')
    const match = /const STAR_VERSION = "([^"]+)"/.exec(source)
    expect(match?.[1]).toBe(version)
  })
})
