/**
 * Minimal type surface for the vendored harness bundle (issue #28).
 *
 * The bundle is vendored plain ESM; this sibling declaration exists only so
 * `tests/dialog-settle.test.ts` can drive it with types (TS7016 otherwise).
 * It intentionally declares the few entry points the contract test uses —
 * NOT the whole SDK.
 */
export type MouseTarget =
  | string
  | [number, number]
  | { x: number; y: number }
  | { selector: string; x?: number; y?: number }

export function click(target: MouseTarget, options?: Record<string, unknown>): Promise<void>
export function dblclick(target: MouseTarget, options?: Record<string, unknown>): Promise<void>
export function press(keyCombo: string): Promise<void>
export function pageInfo(): Promise<Record<string, unknown>>
