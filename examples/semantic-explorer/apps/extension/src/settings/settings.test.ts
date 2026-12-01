import { describe, expect, test } from "bun:test"

import type { Model } from "@semantic-explorer/chatgpt/models"

import { NO_SAVED_SETTINGS, resolveSettings } from "./settings"

const model = (slug: string, options: Partial<Model> = {}): Model => ({
  defaultReasoningEffort: null,
  description: null,
  displayName: slug.toUpperCase(),
  reasoningEfforts: [],
  serviceTiers: [],
  slug,
  ...options,
})

const efforts = (...names: string[]): Model["reasoningEfforts"] =>
  names.map((effort) => ({ description: null, effort }))

const tiers = (...ids: string[]): Model["serviceTiers"] =>
  ids.map((id) => ({ description: null, id, name: `${id} speed` }))

const ALPHA = model("alpha", {
  defaultReasoningEffort: "steady",
  reasoningEfforts: efforts("light", "steady", "deep"),
  serviceTiers: tiers("quick", "quicker"),
})
const BETA = model("beta", { reasoningEfforts: efforts("light", "deep") })
const GAMMA = model("gamma")

describe("resolveSettings", () => {
  test("with nothing saved: the first model, its default effort, the default speed", () => {
    expect(resolveSettings([ALPHA, BETA], NO_SAVED_SETTINGS)).toEqual({
      effort: "steady",
      model: ALPHA,
      tier: null,
    })
  })

  test("with no models there is nothing to resolve", () => {
    expect(resolveSettings([], NO_SAVED_SETTINGS)).toBeNull()
  })

  test("a model with no default effort gets its first listed one", () => {
    expect(resolveSettings([BETA], NO_SAVED_SETTINGS)?.effort).toBe("light")
  })

  test("a default effort the model does not list is passed over for the first listed one", () => {
    const odd = model("odd", {
      defaultReasoningEffort: "unlisted",
      reasoningEfforts: efforts("light"),
    })
    expect(resolveSettings([odd], NO_SAVED_SETTINGS)?.effort).toBe("light")
  })

  test("a model that lists no efforts or tiers resolves to none", () => {
    expect(resolveSettings([GAMMA], { effort: "deep", model: "gamma", tier: "quick" })).toEqual({
      effort: null,
      model: GAMMA,
      tier: null,
    })
  })

  test("saved values the selected model offers are kept", () => {
    expect(
      resolveSettings([ALPHA, BETA], { effort: "deep", model: "alpha", tier: "quicker" })
    ).toEqual({ effort: "deep", model: ALPHA, tier: "quicker" })
  })

  test("a saved model that is gone falls back to the first, with that model's own options", () => {
    expect(
      resolveSettings([BETA, ALPHA], { effort: "steady", model: "retired", tier: "quick" })
    ).toEqual({ effort: "light", model: BETA, tier: null })
  })

  test("a saved effort or tier the model no longer offers falls back to the default", () => {
    expect(
      resolveSettings([ALPHA], { effort: "retired", model: "alpha", tier: "retired" })
    ).toEqual({ effort: "steady", model: ALPHA, tier: null })
  })
})
