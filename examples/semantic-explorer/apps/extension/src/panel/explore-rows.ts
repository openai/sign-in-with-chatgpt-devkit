import type { ExploreBullet, ExploreEvent } from "@semantic-explorer/outline/explore-parser"

import type { ExploreState } from "./store"

/** A node nobody has explored yet. */
export const NO_EXPLORE: ExploreState = { bullets: [], error: null, status: "idle" }

/** A node just asked for: the model searches the web before it writes anything. */
export const SEARCHING: ExploreState = { bullets: [], error: null, status: "searching" }

/**
 * Applies explore parser events to a node's bullets. Bullets the events do not touch keep their
 * identity, so only the rows that changed render.
 */
export const applyExploreEvents = (
  bullets: readonly ExploreBullet[],
  events: readonly ExploreEvent[]
): readonly ExploreBullet[] => {
  const next = [...bullets]

  for (const event of events) {
    if (event.type === "open") {
      next[event.index] = { link: undefined, text: "" }
    } else if (event.type === "text") {
      const open = next[event.index]
      if (open !== undefined) {
        next[event.index] = { ...open, text: open.text + event.delta }
      }
    } else {
      next[event.index] = event.bullet
    }
  }

  return next
}

/**
 * Applies events to a node's state. The first text ends the search: from then on the node is
 * `streaming`, whatever else the model reports.
 */
export const applyExploreState = (
  state: ExploreState,
  events: readonly ExploreEvent[]
): ExploreState => {
  const bullets = applyExploreEvents(state.bullets, events)
  const wrote = events.some((event) => event.type === "text")
  return {
    ...state,
    bullets,
    status: state.status === "searching" && wrote ? "streaming" : state.status,
  }
}
