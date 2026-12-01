/**
 * The "block grain versus sentence grain" lever, which has no switch in the product: the same
 * page's blocks are rendered as the outline input once as extracted and once split into
 * sentences, and each input is sent in one outline call through the product's own model stream
 * (`createSDKStream` over the package's SDK client), timed from the moment each request is issued, with the first listed model at its lowest
 * effort. Runs outside the browser, so its requests are counted here.
 */
import { createMemoryCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import { listModels } from "@semantic-explorer/chatgpt/models"
import { createSDK } from "@semantic-explorer/chatgpt/sdk"
import { createSession } from "@semantic-explorer/chatgpt/session"
import type { Block } from "@semantic-explorer/outline/block"
import { renderOutlineInput } from "@semantic-explorer/outline/outline-prompt"
import { SHARED_CONTEXT } from "@semantic-explorer/outline/prompt-context"
import { pageMovementTarget } from "@semantic-explorer/outline/windows"

import { createSDKStream } from "../src/pipeline/sdk-stream"
import { inSequence } from "./browser"
import { loadLiveCredentials } from "./live-credentials"

/** One call's timings and size. */
export type GrainCall = {
  readonly inputChars: number
  readonly inputTokens: number
  readonly outputTokens: number
  /** Request start to the first complete output line (the first outline row). */
  readonly firstRowMs: number
  readonly totalMs: number
}

/** Both sides of the lever, in the order they ran. */
export type GrainResult = {
  readonly blockCount: number
  readonly sentenceCount: number
  readonly block: readonly GrainCall[]
  readonly sentence: readonly GrainCall[]
}

// A sentence ends at ., ! or ? (with any closing quote or bracket) before whitespace and an
// opening capital, quote or bracket. Good enough for prose; headings, code and tables stay whole.
const SENTENCE_BREAK = /(?<=[.!?]["”’)\]]?)\s+(?=["“‘([]?[A-Z])/u

/** The page's blocks with every prose block split into one block per sentence, renumbered. */
export const splitIntoSentences = (blocks: readonly Block[]): Block[] => {
  const split: Block[] = []
  for (const block of blocks) {
    const prose = block.kind === "text" || block.kind === "quote" || block.kind === "list-item"
    for (const text of prose ? block.text.split(SENTENCE_BREAK) : [block.text]) {
      split.push({ ...block, index: split.length + 1, text })
    }
  }
  return split
}

const callOnce = async (
  stream: ReturnType<typeof createSDKStream>,
  input: ReturnType<typeof renderOutlineInput>
): Promise<GrainCall> => {
  const started = performance.now()
  let text = ""
  let firstRowMs = Number.NaN
  let usage = { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 }
  // Timed from the moment the request is issued, which the stream reports.
  let sentAt = started
  const markSent = (): void => {
    sentAt = performance.now()
  }
  for await (const event of stream(
    {
      content: input.content,
      input: input.task,
      instructions: SHARED_CONTEXT,
      promptCacheKey: `osz:page:${input.cacheKey}`,
    },
    new AbortController().signal,
    markSent
  )) {
    if (event.type === "error") {
      throw new Error(`The grain call failed: ${event.error.kind}: ${event.error.message}`)
    }
    if (event.type === "done") {
      ;({ usage } = event)
    } else if (event.type === "delta") {
      text += event.text
      if (Number.isNaN(firstRowMs) && text.trimStart().includes("\n")) {
        firstRowMs = performance.now() - sentAt
      }
    }
  }
  return {
    firstRowMs,
    inputChars: input.chars,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalMs: performance.now() - sentAt,
  }
}

/**
 * Runs the grain lever on `blocks`: `runs` calls per side, alternating so both sides see the same
 * conditions. Spends `2 * runs` model requests.
 */
export const measureGrain = async (
  blocks: readonly Block[],
  runs: number
): Promise<GrainResult> => {
  const credentials = await loadLiveCredentials()
  if (credentials === null) {
    throw new Error(
      "No usable ChatGPT sign-in for the grain lever; run `bun e2e/sign-in.ts` from apps/extension."
    )
  }
  const store = createMemoryCredentialStore()
  await store.writeCredentials(credentials)
  const session = createSession({ fetch, now: Date.now, store })
  const sdk = createSDK({ fetch, session })
  const listed = await listModels(sdk)
  const [first] = listed.ok ? listed.value : []
  if (first === undefined) {
    throw new Error("The account lists no models")
  }
  const stream = createSDKStream(
    { fetch, session },
    {
      effort: first.reasoningEfforts[0]?.effort ?? null,
      model: first.slug,
      serviceTier: null,
    }
  )
  const sentences = splitIntoSentences(blocks)
  const inputFor = (grain: readonly Block[]) =>
    renderOutlineInput(grain, {
      gists: "inline",
      // The same movement count for both, from the page as extracted.
      movementTarget: pageMovementTarget(blocks),
      part: 1,
      parts: 1,
      range: { end: grain.length, start: 1 },
    })
  const blockInput = inputFor(blocks)
  const sentenceInput = inputFor(sentences)
  const blockCalls: GrainCall[] = []
  const sentenceCalls: GrainCall[] = []
  // One call per side per run, in order, so the sides alternate and see the same conditions.
  await inSequence(
    Array.from({ length: runs }, (_, run) => run),
    async () => {
      blockCalls.push(await callOnce(stream, blockInput))
      sentenceCalls.push(await callOnce(stream, sentenceInput))
    }
  )
  return {
    block: blockCalls,
    blockCount: blocks.length,
    sentence: sentenceCalls,
    sentenceCount: sentences.length,
  }
}
