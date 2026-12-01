/**
 * The commands an extension page sends to the service worker. State the two share (credentials,
 * the sign-in status, the click record) travels through `chrome.storage` instead, so that it
 * survives the worker being stopped; messages are only for asking the worker to do something.
 */
import { failure } from "@semantic-explorer/chatgpt/errors"
import { err } from "@semantic-explorer/chatgpt/result"
import type { Result } from "@semantic-explorer/chatgpt/result"
import type { Session } from "@semantic-explorer/chatgpt/session"
import { z } from "@semantic-explorer/chatgpt/zod"

import { publicAuthError } from "../auth/sign-in-flow"

/** Starts a sign-in in a new tab. `reconsent` asks the user to approve plan usage again. */
export type SignInCommand = { readonly type: "worker/sign-in"; readonly reconsent: boolean }

/** Signs out: clears the stored tokens and revokes the refresh token. */
export type SignOutCommand = { readonly type: "worker/sign-out" }

/** Every command the worker accepts. */
export type WorkerCommand =
  | SignInCommand
  | SignOutCommand
  | { readonly type: "worker/access-token" }

/**
 * The reply to each command. Null means the worker could not carry the command out. How a sign-in
 * or a sign-out went is not in the reply: it shows in the sign-in status and the credentials.
 */
export type WorkerReplyMap = {
  readonly "worker/access-token": Result<string> | null
  readonly "worker/sign-in": { readonly started: boolean } | null
  readonly "worker/sign-out": { readonly signedOut: true } | null
}

/** The reply type for command `C`. */
export type WorkerReply<C extends WorkerCommand> = WorkerReplyMap[C["type"]]

const commandSchema: z.ZodType<WorkerCommand> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("worker/access-token") }),
  z.object({ reconsent: z.boolean(), type: z.literal("worker/sign-in") }),
  z.object({ type: z.literal("worker/sign-out") }),
])

/**
 * True when a runtime message is a well-formed worker command. Content script events arrive on
 * the same channel and must be left alone.
 */
export const isWorkerCommand = (
  message: unknown,
  sender: Pick<chrome.runtime.MessageSender, "id" | "url">,
  runtime: Pick<typeof chrome.runtime, "id" | "getURL">
): message is WorkerCommand =>
  sender.id === runtime.id &&
  sender.url?.startsWith(runtime.getURL("")) === true &&
  commandSchema.safeParse(message).success

/** Sends a command to the service worker, waking it if needed, and resolves with its reply. */
export const sendToWorker = <C extends WorkerCommand>(command: C): Promise<WorkerReply<C>> =>
  chrome.runtime.sendMessage<C, WorkerReply<C>>(command)

/** Resolves a token from the worker. Transport failures never start a refresh in the panel. */
export const requestAccessToken = async (
  request = () => sendToWorker({ type: "worker/access-token" })
): Promise<Result<string>> => {
  try {
    return (await request()) ?? err(failure("network"))
  } catch {
    return err(failure("network"))
  }
}

/** The worker completes a refresh and its durable write even if the requesting panel disappears. */
export const accessTokenForPanel = async (session: Session): Promise<Result<string>> => {
  const token = await session.accessToken()
  return token.ok ? token : err(publicAuthError(token.error))
}
