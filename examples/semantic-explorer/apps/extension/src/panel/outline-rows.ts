import type { Movement } from "@semantic-explorer/outline/movement"
import type { OutlineEvent } from "@semantic-explorer/outline/outline-parser"
import type { OutlineWindow } from "@semantic-explorer/outline/outline-prompt"

/** One movement as the panel shows it. */
export type MovementRow = {
  /**
   * The first block of the movement. It is final from the moment the row opens and no two
   * movements share it, so it is also the row's key.
   */
  readonly start: number
  /** The last block. The model's claim until the row is `final`. */
  readonly end: number
  /** The 1-based outline window the row came from, or 0 for a row loaded from the cache. */
  readonly window: number
  readonly heading: string
  readonly gist: string
  /** False while the outline call can still move the last block. A retelling waits for this. */
  readonly final: boolean
  /**
   * `streaming` from the row's heading line until its gist is complete, whether the gist comes in
   * the outline call or from a call of its own; `failed` when that separate call failed and the
   * gist is missing.
   */
  readonly gistStatus: "streaming" | "done" | "failed"
}

/** The outline on screen. */
export type OutlineRows = {
  /** Row keys in page order. Its identity changes only when a row is added or removed. */
  readonly keys: readonly number[]
  /** Rows by key. A row's identity changes only when that row changes. */
  readonly rows: ReadonlyMap<number, MovementRow>
  /** The key of the row each window is still writing, by window. */
  readonly open: ReadonlyMap<number, number>
}

/** An outline with no rows. */
export const NO_ROWS: OutlineRows = { keys: [], open: new Map(), rows: new Map() }

/** What one outline window's parser reported in one batch. */
export type WindowEvents = {
  readonly window: number
  /**
   * Where the window's gists come from. In a `separate` window a movement closes with no gist and
   * its row keeps streaming until its own gist call ends.
   */
  readonly gists: OutlineWindow["gists"]
  readonly events: readonly OutlineEvent[]
}

/** Updates from the separate gist calls, ordered with the outline events that create their rows. */
export type GistUpdate =
  | { readonly kind: "gist"; readonly start: number; readonly delta: string }
  | { readonly kind: "gist-end"; readonly start: number; readonly gist: string | null }
  | { readonly kind: "gist-restart"; readonly start: number }

const changeGist = (row: MovementRow, update: GistUpdate): MovementRow => {
  if (update.kind === "gist") {
    return { ...row, gist: row.gist + update.delta }
  }
  if (update.kind === "gist-restart") {
    return { ...row, gist: "", gistStatus: "streaming" }
  }
  // Half a sentence is not a gist: a gist that failed is shown as not written, with no words.
  return update.gist === null
    ? { ...row, gist: "", gistStatus: "failed" }
    : { ...row, gist: update.gist, gistStatus: "done" }
}

const withKey = (keys: readonly number[], start: number): readonly number[] => {
  if (keys.includes(start)) {
    return keys
  }
  const after = keys.findIndex((key) => key > start)
  const position = after === -1 ? keys.length : after

  return [...keys.slice(0, position), start, ...keys.slice(position)]
}

/**
 * Applies parser events from any number of windows to the rows. Windows stream in parallel and in
 * no particular order, and rows are kept in page order by their first block, so a later window's
 * rows can be on screen before an earlier window's and move down when those arrive.
 */
export const applyOutlineEvents = (
  state: OutlineRows,
  batches: readonly (WindowEvents | GistUpdate)[]
): OutlineRows => {
  if (batches.length === 0) {
    return state
  }
  const rows = new Map(state.rows)
  const open = new Map(state.open)
  let { keys } = state

  let changed = false
  for (const batch of batches) {
    if (!("events" in batch)) {
      const row = rows.get(batch.start)
      if (row !== undefined) {
        rows.set(batch.start, changeGist(row, batch))
        changed = true
      }
      continue
    }
    const { events, gists, window } = batch
    changed ||= events.length > 0
    for (const event of events) {
      if (event.type === "open") {
        const { end, start } = event.range
        const { heading } = event
        rows.set(start, {
          end,
          final: false,
          gist: "",
          gistStatus: "streaming",
          heading,
          start,
          window,
        })
        open.set(window, start)
        keys = withKey(keys, start)
      } else if (event.type === "gist") {
        const row = rows.get(open.get(window) ?? Number.NaN)
        if (row !== undefined) {
          rows.set(row.start, { ...row, gist: row.gist + event.delta })
        }
      } else if (event.type === "close") {
        const { gist, heading, range } = event.movement
        const { end, start } = range
        const gistStatus = gists === "separate" && gist === "" ? "streaming" : "done"
        rows.set(start, { end, final: true, gist, gistStatus, heading, start, window })
        keys = withKey(keys, start)
      }
    }
  }

  return changed ? { keys, open, rows } : state
}

/** The rows for a finished outline, as loaded from the cache. */
export const rowsFromMovements = (movements: readonly Movement[]): OutlineRows => {
  const rows = new Map<number, MovementRow>()

  for (const { gist, heading, range } of movements) {
    const { end, start } = range
    rows.set(start, { end, final: true, gist, gistStatus: "done", heading, start, window: 0 })
  }

  return { keys: [...rows.keys()], open: new Map(), rows }
}

/** Removes every row that came from one of `windows`, before those windows are run again. */
export const dropWindows = (state: OutlineRows, windows: readonly number[]): OutlineRows => {
  const rows = new Map<number, MovementRow>()
  const open = new Map<number, number>()

  for (const key of state.keys) {
    const row = state.rows.get(key)
    if (row !== undefined && !windows.includes(row.window)) {
      rows.set(key, row)
    }
  }

  for (const [window, start] of state.open) {
    if (!windows.includes(window)) {
      open.set(window, start)
    }
  }

  return { keys: [...rows.keys()], open, rows }
}

/** A row as the movement the outline package works with. `id` is its 1-based position. */
export const movementOfRow = (row: MovementRow, id: number): Movement => ({
  gist: row.gist,
  heading: row.heading,
  id,
  range: { end: row.end, start: row.start },
})
