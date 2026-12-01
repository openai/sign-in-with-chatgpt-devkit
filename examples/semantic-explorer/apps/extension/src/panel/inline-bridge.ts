/**
 * Inline view from the panel's side. The outline stays in the store; this sends the page a
 * snapshot of it whenever it changes, at most once per animation frame, and turns what the reader
 * does in the page back into store actions. Contract: `.scratch/inline-contract.md`.
 */
import type {
  ContentEvent,
  InlineBullet,
  InlineExplore,
  InlineIntent,
  InlineOffResponse,
  InlineResponse,
  InlineSection,
  InlineSnapshot,
} from "../messages"
import { connectInline, onContentEvent, requestInline, requestInlineOff } from "../messages"
import type { PanelActions } from "./controller"
import { pointPath } from "./explore-path"
import type { PanelState, PanelStore } from "./store"
import { webURL } from "./web-link"

/** The actions inline view asks for. */
export type InlineActions = Pick<
  PanelActions,
  "collapse" | "explore" | "retryCompact" | "setView" | "toggle"
>

/** How the bridge reaches the page. The default is the extension's messaging. */
export type InlineTransport = {
  readonly show: (tabId: number, snapshot: InlineSnapshot) => Promise<InlineResponse>
  readonly hide: (tabId: number) => Promise<InlineOffResponse>
  /** Opens the port whose closing tells the page the panel is gone. */
  readonly connect: (tabId: number) => { readonly disconnect: () => void }
  readonly listen: (listener: (event: ContentEvent, tabId: number) => void) => () => void
  /** Runs `run` before the next paint. */
  readonly schedule: (run: () => void) => void
}

const browserTransport: InlineTransport = {
  connect: connectInline,
  hide: requestInlineOff,
  listen: onContentEvent,
  schedule: (run) => {
    requestAnimationFrame(run)
  },
  show: requestInline,
}

const bulletOf = (text: string, link: { title: string; url: string } | undefined): InlineBullet => {
  const url = link === undefined ? undefined : webURL(link.url)
  return link !== undefined && url !== undefined
    ? { link: { title: link.title, url }, text }
    : { text }
}

const pointsOf = (state: PanelState, start: number): InlineSection["points"] => {
  if (!state.expanded.has(start)) {
    return []
  }
  const parts = state.compact.get(start)?.parts ?? []
  return parts.flatMap((part, partIndex) =>
    part.map((point, index) => ({
      end: point.range.end,
      path: pointPath(start, partIndex, index),
      start: point.range.start,
      text: point.text,
    }))
  )
}

const sectionsOf = (state: PanelState, blockCount: number): InlineSection[] => {
  const { keys, rows } = state.outline
  return keys.flatMap((start, position) => {
    const row = rows.get(start)
    // A streaming row's end is a claim: keep it inside the page and short of the next section.
    const next = keys[position + 1] ?? blockCount + 1
    const end = Math.min(row?.end ?? start, next - 1, blockCount)
    if (row === undefined || end < start) {
      return []
    }
    return [
      {
        end,
        final: row.final,
        gist: row.gist,
        gistStatus: row.gistStatus,
        heading: row.heading,
        open: state.expanded.has(start),
        points: pointsOf(state, start),
        pointsStatus: state.compact.get(start)?.status ?? "idle",
        start,
      },
    ]
  })
}

const exploreOf = (state: PanelState): InlineExplore[] => {
  const nodes = [...state.explore].map(([path, node]): InlineExplore => ({
    bullets: node.bullets.map((bullet) => bulletOf(bullet.text, bullet.link)),
    open: state.exploring.has(path),
    path,
    status: node.status,
  }))
  // A node opened a moment ago may have no state yet.
  for (const path of state.exploring) {
    if (!state.explore.has(path)) {
      nodes.push({ bullets: [], open: true, path, status: "idle" })
    }
  }
  return nodes
}

/** What inline view shows of `state`, or `null` when there is no extracted page to show it in. */
export const inlineSnapshot = (state: PanelState, seq: number): InlineSnapshot | null =>
  state.page.state === "extracted"
    ? {
        explore: exploreOf(state),
        fingerprint: state.page.fingerprint,
        sections: sectionsOf(state, state.page.blocks.length),
        seq,
      }
    : null

// The fields a snapshot is made of. A snapshot is sent only when one of them changes identity.
const sourceOf = (state: PanelState) =>
  [
    state.page,
    state.outline,
    state.compact,
    state.expanded,
    state.explore,
    state.exploring,
  ] as const

const isShowing = (state: PanelState): boolean =>
  state.view === "inline" && state.page.state === "extracted" && state.tabId !== null

// The node at `path` in `snapshot`: a point of an open section, or a bullet of an open node.
const nodeExists = (snapshot: InlineSnapshot, path: string): boolean => {
  const isPoint = snapshot.sections.some(
    (section) => section.open && section.points.some((point) => point.path === path)
  )
  const cut = path.lastIndexOf("/")
  const parent = snapshot.explore.find((node) => node.path === path.slice(0, cut))
  const index = Number(path.slice(cut + 1))
  return isPoint || (parent !== undefined && parent.open && index < parent.bullets.length)
}

/**
 * Whether the page may ask for `intent`, given what it was last shown. The page's own script can
 * send messages too, so an intent has to name a control the snapshot put there, in a state that
 * allows it; anything else would let the page spend the reader's quota.
 */
const isAllowed = (snapshot: InlineSnapshot, intent: InlineIntent): boolean => {
  switch (intent.kind) {
    case "toggle-section": {
      return snapshot.sections.some((section) => section.start === intent.start)
    }
    case "retry-points": {
      return snapshot.sections.some(
        (section) =>
          section.start === intent.start && section.open && section.pointsStatus === "error"
      )
    }
    case "explore": {
      const node = snapshot.explore.find((each) => each.path === intent.path)
      const isClosed = node === undefined || !node.open || node.status === "error"
      return isClosed && nodeExists(snapshot, intent.path)
    }
    case "collapse": {
      return snapshot.explore.some((node) => node.path === intent.path && node.open)
    }
    case "off": {
      return true
    }
    default: {
      return intent satisfies never
    }
  }
}

const intentFor = (actions: InlineActions, intent: InlineIntent): void => {
  switch (intent.kind) {
    case "toggle-section": {
      actions.toggle(intent.start)
      break
    }
    case "retry-points": {
      actions.retryCompact(intent.start)
      break
    }
    case "explore": {
      actions.explore(intent.path)
      break
    }
    case "collapse": {
      actions.collapse(intent.path)
      break
    }
    case "off": {
      actions.setView("sidebar")
      break
    }
    default: {
      intent satisfies never
    }
  }
}

/**
 * Keeps the page in the panel's tab showing the outline inline while `view` is "inline", and
 * restores it when the view goes back to the sidebar or the tab changes. Returns a function that
 * stops the bridge and restores the page.
 */
export const mountInlineBridge = (
  store: PanelStore,
  actions: InlineActions,
  transport: InlineTransport = browserTransport
): (() => void) => {
  let shownIn: number | null = null
  let port: { readonly disconnect: () => void } | undefined
  let sent: readonly unknown[] | undefined
  let lastShown: InlineSnapshot | undefined
  let scheduled = false
  let inFlight = false
  let again = false
  let seq = 0
  /**
   * Which showing of inline view is current. Every start and stop makes a new one, so a reply,
   * or a follow-up send, that belongs to an earlier one (another tab, another page) changes nothing.
   */
  let session = 0
  let disposed = false

  const fail = (): void => {
    if (store.getState().view === "inline") {
      actions.setView("sidebar")
    }
  }

  // The page has gone back to how it was: by our request, or on its own.
  const forget = (): void => {
    port?.disconnect()
    port = undefined
    shownIn = null
    sent = undefined
    lastShown = undefined
    session += 1
  }

  const stop = (): void => {
    if (shownIn === null) {
      return
    }
    void transport.hide(shownIn).catch(() => {
      // The tab is gone or no longer has the content script: there is nothing to restore.
    })
    forget()
  }

  const send = async (): Promise<void> => {
    scheduled = false
    const state = store.getState()
    const { tabId } = state
    if (disposed || !isShowing(state) || tabId === null) {
      return
    }
    if (inFlight) {
      again = true
      return
    }
    // Snapshots never go backwards, across panel reloads too.
    seq = Math.max(seq + 1, Date.now())
    const snapshot = inlineSnapshot(state, seq)
    if (snapshot === null) {
      return
    }
    if (shownIn !== tabId) {
      stop()
      shownIn = tabId
      port = transport.connect(tabId)
    }
    const mine = session
    sent = sourceOf(state)
    lastShown = snapshot
    inFlight = true
    let shown = false
    try {
      const reply = await transport.show(tabId, snapshot)
      shown = reply.ok
    } catch {
      shown = false
    }
    inFlight = false
    if (disposed) {
      return
    }
    if (!shown && mine === session) {
      fail()
    }
    if (again) {
      again = false
      request()
    }
  }

  const request = (): void => {
    if (!scheduled && !disposed) {
      scheduled = true
      transport.schedule(() => {
        void send()
      })
    }
  }

  const update = (state: PanelState): void => {
    // Another tab, or nothing to show: the page that was showing goes back to how it was.
    if (!isShowing(state) || (shownIn !== null && shownIn !== state.tabId)) {
      stop()
    }
    if (!isShowing(state)) {
      return
    }
    const source = sourceOf(state)
    if (
      shownIn !== state.tabId ||
      sent === undefined ||
      source.some((field, at) => field !== sent?.[at])
    ) {
      request()
    }
  }

  const unsubscribe = store.subscribe(update)
  const unlisten = transport.listen((event, tabId) => {
    const state = store.getState()
    // Only about the view this panel is showing now: its tab and the page it was shown for.
    const isShown =
      event.type === "content/inline-intent" &&
      tabId === shownIn &&
      tabId === state.tabId &&
      lastShown !== undefined &&
      event.fingerprint === lastShown.fingerprint
    if (!isShown) {
      return
    }
    if (event.intent.kind === "off") {
      // The page has restored itself already.
      forget()
      intentFor(actions, event.intent)
      return
    }
    const isCurrent =
      state.view === "inline" &&
      state.page.state === "extracted" &&
      event.fingerprint === state.page.fingerprint &&
      lastShown !== undefined &&
      isAllowed(lastShown, event.intent)
    if (isCurrent) {
      intentFor(actions, event.intent)
    }
  })
  update(store.getState())

  return () => {
    disposed = true
    unsubscribe()
    unlisten()
    stop()
  }
}
