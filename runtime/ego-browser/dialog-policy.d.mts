/**
 * Type declarations for dialog-policy.mjs (issue #28).
 *
 * Sibling declaration, same precedent as screenshot-clip.d.mts: the runtime
 * ships plain ESM `.mjs`, and `tests/dialog-policy.test.ts` needs types for it
 * under tsconfig's tests/ scope (TS7016 otherwise).
 */
export type DialogPolicy = 'accept' | 'dismiss' | 'ignore'

export interface DialogDecision {
  accept: boolean
  promptText: string | undefined
}

export interface DialogRecord {
  type: string
  message: string
  accept: boolean
  handled: boolean
  promptText?: string
}

export const DIALOG_POLICIES: readonly DialogPolicy[]

export function normalizePolicy(raw: unknown): DialogPolicy

export function decideDialogAction(input?: {
  policy?: unknown
  text?: unknown
  dialog?: { type?: string } | null
}): DialogDecision

export function shapeDialogResult(
  dialog: { type?: unknown; message?: unknown } | null | undefined,
  decision: { accept?: boolean; promptText?: string } | null | undefined,
  options?: { handled?: boolean },
): DialogRecord | null
