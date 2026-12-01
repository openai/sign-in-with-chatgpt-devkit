import type { ChatGPTError } from "./errors.ts"

/**
 * The outcome of a fallible operation. Every function in this package that can fail returns one of
 * these instead of throwing, so a caller handles failure by checking `ok`.
 */
export type Result<T, E = ChatGPTError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E }

/** Wraps a success value. */
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value })

/** Wraps a failure value. */
export const err = <E>(error: E): Result<never, E> => ({ error, ok: false })
