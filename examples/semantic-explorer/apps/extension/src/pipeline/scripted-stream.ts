/** Test support: a model stream whose responses a test writes by hand, one piece at a time. */
import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"

import type { ModelRequest, ModelStream, ModelStreamEvent, TokenUsage } from "./model-stream"

/** One request the scripted stream received, with the controls to answer it. */
export type ScriptedCall = {
  readonly request: ModelRequest
  /** True from the request until its stream has ended. */
  readonly open: () => boolean
  /** Delivers a text delta. */
  readonly send: (text: string) => void
  /** Reports that the model started searching the web. */
  readonly search: () => void
  /** Reports a sign of life with no text, such as a search still running. */
  readonly progress: () => void
  /** Ends the response successfully. */
  readonly finish: (usage?: TokenUsage) => void
  /** Ends the response with an error. */
  readonly fail: (error: ChatGPTError) => void
}

/** A model stream for tests, and every call it has received, oldest first. */
export type ScriptedStream = {
  readonly stream: ModelStream
  readonly calls: ScriptedCall[]
  /** How many calls have not ended yet. */
  readonly inFlight: () => number
}

/** The usage a scripted response reports unless the test gives another. */
export const SCRIPTED_USAGE: TokenUsage = {
  cachedInputTokens: 0,
  inputTokens: 10,
  outputTokens: 5,
}

/**
 * Creates a model stream that answers only when the test says so. A request whose signal aborts
 * ends with a `cancelled` error, like the real one.
 */
export const createScriptedStream = (): ScriptedStream => {
  const calls: ScriptedCall[] = []

  return {
    calls,
    inFlight: () => calls.filter((call) => call.open()).length,
    stream: (request, signal, onSent) =>
      new ReadableStream<ModelStreamEvent>({
        start(controller) {
          let open = true
          // A scripted request needs no token, so it is on its way as soon as it is made.
          onSent()
          const end = (event: ModelStreamEvent): void => {
            if (open) {
              open = false
              signal.removeEventListener("abort", abort)
              controller.enqueue(event)
              controller.close()
            }
          }
          const abort = (): void => end({ error: failure("cancelled"), type: "error" })
          calls.push({
            fail: (error) => end({ error, type: "error" }),
            finish: (usage = SCRIPTED_USAGE) => end({ type: "done", usage }),
            open: () => open,
            request,
            progress: () => {
              if (open) {
                controller.enqueue({ type: "progress" })
              }
            },
            search: () => {
              if (open) {
                controller.enqueue({ type: "searching" })
              }
            },
            send: (text) => {
              if (open) {
                controller.enqueue({ text, type: "delta" })
              }
            },
          })
          if (signal.aborted) {
            abort()
          } else {
            signal.addEventListener("abort", abort, { once: true })
          }
        },
      }),
  }
}
