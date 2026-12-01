import type { OpenAI } from "openai"

import { failure, requestIdOf } from "./errors.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { errorFromSDK } from "./sdk.ts"
import { z } from "./zod.ts"

// The list is small and is fetched when a panel opens, so it should fail fast rather than hang.
const TIMEOUT_MS = 30_000

/** A reasoning effort a model accepts in `reasoning.effort`. */
export type ReasoningEffortOption = {
  readonly effort: string
  readonly description: string | null
}

/** A speed tier a model offers besides the default, to pass as `service_tier`. */
export type ServiceTierOption = {
  readonly id: string
  /** What to show the user. */
  readonly name: string
  readonly description: string | null
}

/**
 * A model the signed-in account can use. Everything an app shows or sends about a model (its
 * slug, reasoning efforts and service tiers) should come from here rather than be hardcoded.
 */
export type Model = {
  /** What to pass as `model` in a request. */
  readonly slug: string
  /** What to show the user. */
  readonly displayName: string
  readonly description: string | null
  /** The effort the server applies when a request names none. */
  readonly defaultReasoningEffort: string | null
  /** In the server's order, which runs from least to most effort. */
  readonly reasoningEfforts: readonly ReasoningEffortOption[]
  /** Empty when the model only has the default tier. */
  readonly serviceTiers: readonly ServiceTierOption[]
}

const text = z.string().nullish().catch(null)

// Entries that cannot be read are dropped instead of failing the list they are in.
const listOf = <T>(entry: z.ZodType<T>) =>
  z
    .array(entry.nullable().catch(null))
    .nullish()
    .catch(null)
    .transform((entries) => (entries ?? []).flatMap((value) => (value === null ? [] : [value])))

const modelSchema = z.object({
  default_reasoning_level: text,
  description: text,
  display_name: text,
  service_tiers: listOf(z.object({ description: text, id: z.string().min(1), name: text })),
  slug: z.string().min(1),
  supported_reasoning_levels: listOf(z.object({ description: text, effort: z.string().min(1) })),
  visibility: text,
})

// The plan route answers `{ models: [...] }` with its own entry format, which the SDK has no
// type for, so the body is parsed here.
const modelListSchema = z
  .object({ models: z.array(modelSchema.nullable().catch(null)) })
  .transform((body): Model[] =>
    body.models.flatMap((model) =>
      model !== null && model.visibility === "list"
        ? [
            {
              defaultReasoningEffort: model.default_reasoning_level ?? null,
              description: model.description ?? null,
              displayName: model.display_name ?? model.slug,
              reasoningEfforts: model.supported_reasoning_levels.map((level) => ({
                description: level.description ?? null,
                effort: level.effort,
              })),
              serviceTiers: model.service_tiers.map((tier) => ({
                description: tier.description ?? null,
                id: tier.id,
                name: tier.name ?? tier.id,
              })),
              slug: model.slug,
            },
          ]
        : []
    )
  )

/**
 * Lists the models to offer the user, in the server's order. Only entries the server marks for
 * listing are returned. Pass the client from `createSDK`; the request goes through the SDK's
 * generic `get`, because the SDK's own model list expects a different body.
 */
export const listModels = async (sdk: OpenAI): Promise<Result<readonly Model[]>> => {
  const request = sdk.get("/models", { timeout: TIMEOUT_MS })
  const received = await request.asResponse().catch(errorFromSDK)
  if ("kind" in received) {
    return err(received)
  }
  try {
    const models = modelListSchema.safeParse(await request)
    if (models.success) {
      return ok(models.data)
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      return err(errorFromSDK(error))
    }
  }
  return err(
    failure("invalid-response", {
      code: null,
      requestId: requestIdOf(received.headers),
      status: received.status,
    })
  )
}
