/**
 * src/client/obscura-locale.ts — the obscura channel's panel copy.
 *
 * Kept in its OWN module instead of inline in src/client/index.ts for a
 * structural reason: the locale ratchet (tests/locale-guard.test.ts) counts
 * hard-coded CJK literals per client file and only lets that number shrink, so
 * a new zh string inline in index.ts turns the guard red. A file whose name
 * carries `locale` is the guard's own definition of "this IS the dictionary".
 *
 * Both languages live together here so a key can never exist in one and not the
 * other — the parity test reads them as one object.
 */

/** Singleton default label for an obscura row (mirrors host OBSCURA_LABEL). */
export const OBSCURA_LABEL = 'Obscura（受管）'

export const OBSCURA_COPY_EN = {
	linksAddObscura: 'Add obscura (managed)',
	linksAddObscuraExists: 'The obscura link already exists — local-only, one per machine',
	linksObscuraPathHint: 'obscura.exe path — empty = auto-detect (PATH → Program Files\\opt → %LOCALAPPDATA%)',
	linksObscuraStorageHint: 'cookie profile dir — empty = <stateDir>/obscura-profile (persists across serve restarts only)',
	linksObscuraStealth: 'stealth',
	badgeObscuraHeadless: 'OS · headless',
} as const

export const OBSCURA_COPY_ZH = {
	linksAddObscura: '添加 obscura（受管）',
	linksAddObscuraExists: 'obscura 连接已存在——仅限本机，一台机器只允许一条',
	linksObscuraPathHint: 'obscura.exe 路径——留空 = 自动检测（PATH → Program Files\\opt → %LOCALAPPDATA%）',
	linksObscuraStorageHint: 'cookie 落盘目录——留空 = <stateDir>/obscura-profile（仅跨 serve 重启持久）',
	linksObscuraStealth: 'stealth',
	badgeObscuraHeadless: 'OS·无头',
} as const
