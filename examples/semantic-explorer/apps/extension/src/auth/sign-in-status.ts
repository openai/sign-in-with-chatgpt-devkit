import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { z } from "@semantic-explorer/chatgpt/zod"

import { sessionArea } from "../storage/areas"
import { jsonRecord } from "../storage/json-record"

/**
 * Where a sign-in attempt stands, as the panel shows it. The worker writes it and the panel reads
 * it and watches it change, so an attempt survives the panel closing.
 */
export type SignInStatus =
  | { readonly phase: "idle" }
  | { readonly phase: "pending" }
  | { readonly phase: "failed"; readonly error: ChatGPTError }

const details = {
  code: z.string().nullable(),
  message: z.string(),
  requestId: z.string().nullable(),
  retryable: z.boolean(),
  status: z.number().nullable(),
}

// The errors a sign-in can end with. They are written by this extension's own worker, so anything
// that does not parse is treated as no status at all.
const errorSchema: z.ZodType<ChatGPTError> = z.discriminatedUnion("kind", [
  z.object({
    ...details,
    kind: z.enum([
      "signed-out",
      "not-eligible",
      "not-permitted",
      "unavailable",
      "network",
      "interrupted",
      "incomplete",
      "invalid-response",
      "cancelled",
      "access-denied",
      "api",
    ]),
  }),
  z.object({ ...details, kind: z.literal("usage-limit"), usageURL: z.string() }),
  z.object({ ...details, kind: z.literal("unsupported-capability"), param: z.string().nullable() }),
  z.object({
    ...details,
    kind: z.literal("sign-in-failed"),
    reason: z.enum([
      "callback-mismatch",
      "state-mismatch",
      "issuer-mismatch",
      "authorization-error",
      "missing-code",
      "missing-client-id",
      "client-id-mismatch",
      "code-rejected",
      "invalid-token-response",
      "invalid-id-token",
    ]),
  }),
])

const statusSchema: z.ZodType<SignInStatus> = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("idle") }),
  z.object({ phase: z.literal("pending") }),
  z.object({ error: errorSchema, phase: z.literal("failed") }),
])

/** The sign-in status record in session storage. */
export const signInStatusRecord = jsonRecord(sessionArea, "signIn.status", statusSchema)
