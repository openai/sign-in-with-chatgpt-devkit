import type { Model } from "@semantic-explorer/chatgpt/models"

/**
 * What the user picked, as saved. Each is the server's own name for the option, or null when the
 * user never picked one. Nothing here is checked against the model list until it is resolved.
 */
export type SavedSettings = {
  /** A model slug. */
  readonly model: string | null
  /** One of the model's reasoning efforts. */
  readonly effort: string | null
  /** The id of one of the model's service tiers. Null is the default speed. */
  readonly tier: string | null
  /**
   * The panel's typeface and size, as the reader typed them (see `appearance.ts`). Absent from
   * settings saved before they existed; null or absent is the default.
   */
  readonly fontFamily?: string | null | undefined
  readonly fontSize?: string | null | undefined
  readonly theme?: string | null | undefined
}

/** Settings before the user has picked anything. */
export const NO_SAVED_SETTINGS: SavedSettings = { effort: null, model: null, tier: null }

/** The settings a request is made with: the saved ones, checked against the account's models. */
export type ResolvedSettings = {
  readonly model: Model
  /** Null when the model lists no efforts; the request then names none. */
  readonly effort: string | null
  /** Null is the default speed; the request then names no service tier. */
  readonly tier: string | null
}

const defaultEffort = (model: Model): string | null => {
  const listed = model.reasoningEfforts.map((option) => option.effort)
  const preferred = model.defaultReasoningEffort

  return preferred !== null && listed.includes(preferred) ? preferred : (listed[0] ?? null)
}

/**
 * Resolves the saved settings against the account's model list. Nothing is assumed about which
 * models, efforts or tiers exist: the model falls back to the first in the server's order, the
 * effort to that model's default (or its first listed one), and the speed to the default tier,
 * whenever the saved value is missing or no longer offered. Null when the list is empty.
 */
export const resolveSettings = (
  models: readonly Model[],
  saved: SavedSettings
): ResolvedSettings | null => {
  const model = models.find((candidate) => candidate.slug === saved.model) ?? models[0]
  if (model === undefined) {
    return null
  }
  const offersEffort = model.reasoningEfforts.some((option) => option.effort === saved.effort)
  const offersTier = model.serviceTiers.some((option) => option.id === saved.tier)

  return {
    effort: offersEffort ? saved.effort : defaultEffort(model),
    model,
    tier: offersTier ? saved.tier : null,
  }
}
