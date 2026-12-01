import { expect, test } from "bun:test"

import type { Block } from "@semantic-explorer/outline/block"

import type { ContentEvent, InlineIntent, InlineResponse, InlineSnapshot } from "../messages"
import type { InlineActions, InlineTransport } from "./inline-bridge"
import { inlineSnapshot, mountInlineBridge } from "./inline-bridge"
import type { MovementRow } from "./outline-rows"
import { createPanelStore } from "./store"
import type { PanelStore } from "./store"

const FINGERPRINT = "a-1-2"

const blocks: Block[] = Array.from({ length: 12 }, (_, position) => ({
  index: position + 1,
  kind: position % 4 === 0 ? "heading" : "text",
  level: position % 4 === 0 ? 2 : 0,
  text: `Block ${position + 1}`,
}))

const row = (start: number, end: number, final = true): MovementRow => ({
  end,
  final,
  gist: `Gist ${start}`,
  gistStatus: "done",
  heading: `Heading ${start}`,
  start,
  window: 1,
})

const pageWith = (store: PanelStore, rows: readonly MovementRow[]): void => {
  store.setState({
    outline: {
      keys: rows.map((each) => each.start),
      open: new Map(),
      rows: new Map(rows.map((each) => [each.start, each])),
    },
    page: { blocks, fingerprint: FINGERPRINT, state: "extracted", title: "T", url: "https://a.b/" },
    tabId: 7,
  })
}

type Recorder = {
  readonly transport: InlineTransport
  readonly shown: InlineSnapshot[]
  readonly hidden: number[]
  readonly disconnected: number[]
  /** Runs what the bridge scheduled for the next frame. */
  readonly frame: () => Promise<void>
  readonly deliver: (event: ContentEvent, tabId?: number) => void
}

const recorder = (): Recorder => {
  const shown: InlineSnapshot[] = []
  const hidden: number[] = []
  const disconnected: number[] = []
  let queued: (() => void)[] = []
  let listener: ((event: ContentEvent, tabId: number) => void) | undefined
  const transport: InlineTransport = {
    connect: (tabId) => ({ disconnect: () => disconnected.push(tabId) }),
    hide: (tabId) => {
      hidden.push(tabId)
      return Promise.resolve({ durationMs: 1, wasOn: true })
    },
    listen: (next) => {
      listener = next
      return () => {
        listener = undefined
      }
    },
    schedule: (run) => {
      queued.push(run)
    },
    show: (_tabId, snapshot) => {
      shown.push(snapshot)
      return Promise.resolve({ durationMs: 1, ok: true })
    },
  }
  const frame = async (): Promise<void> => {
    const runs = queued
    queued = []
    for (const run of runs) {
      run()
    }
    // Lets the send's reply settle.
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    disconnected,
    frame,
    hidden,
    deliver: (event, tabId = 7) => listener?.(event, tabId),
    shown,
    transport,
  }
}

// Runs frames until follow-up sends, which are scheduled only once a reply settles, have gone.
const settle = async (page: Recorder): Promise<void> => {
  await page.frame()
  await page.frame()
  await page.frame()
}

const intentEvent = (intent: InlineIntent, fingerprint = FINGERPRINT): ContentEvent => ({
  fingerprint,
  intent,
  type: "content/inline-intent",
})

const recordingActions = (store: PanelStore) => {
  const calls: string[] = []
  const actions: InlineActions = {
    collapse: (path) => calls.push(`collapse ${path}`),
    explore: (path) => calls.push(`explore ${path}`),
    retryCompact: (start) => calls.push(`retry ${start}`),
    setView: (view) => {
      calls.push(`view ${view}`)
      store.setState({ view })
    },
    toggle: (start) => calls.push(`toggle ${start}`),
  }
  return { actions, calls }
}

test("a snapshot carries sections, open points by path, and explore nodes", () => {
  const store = createPanelStore()
  pageWith(store, [row(1, 4), row(5, 12)])
  store.setState({
    compact: new Map([
      [
        5,
        {
          error: null,
          parts: [
            [{ range: { end: 6, start: 6 }, text: "First point" }],
            [{ range: { end: 9, start: 8 }, text: "Second point" }],
          ],
          status: "streaming",
        },
      ],
    ]),
    expanded: new Set([5]),
    explore: new Map([
      [
        "5/1.0",
        {
          bullets: [
            { link: { title: "Source", url: "https://example.org/" }, text: "Found" },
            { link: { title: "Bad", url: "ftp://example.org/file" }, text: "Unsafe link" },
          ],
          error: null,
          status: "ready",
        },
      ],
    ]),
    exploring: new Set(["5/1.0", "5/0.0"]),
  })
  const snapshot = inlineSnapshot(store.getState(), 3)
  expect(snapshot?.sections.map((section) => [section.start, section.end, section.open])).toEqual([
    [1, 4, false],
    [5, 12, true],
  ])
  expect(snapshot?.sections[1]?.points).toEqual([
    { end: 6, path: "5/0.0", start: 6, text: "First point" },
    { end: 9, path: "5/1.0", start: 8, text: "Second point" },
  ])
  expect(snapshot?.sections[1]?.pointsStatus).toBe("streaming")
  expect(snapshot?.explore).toEqual([
    {
      bullets: [
        { link: { title: "Source", url: "https://example.org/" }, text: "Found" },
        { text: "Unsafe link" },
      ],
      open: true,
      path: "5/1.0",
      status: "ready",
    },
    { bullets: [], open: true, path: "5/0.0", status: "idle" },
  ])
})

test("a streaming section's end is kept short of the next section and inside the page", () => {
  const store = createPanelStore()
  pageWith(store, [row(1, 6, false), row(5, 40, false)])
  const snapshot = inlineSnapshot(store.getState(), 1)
  expect(snapshot?.sections.map((section) => [section.start, section.end])).toEqual([
    [1, 4],
    [5, 12],
  ])
})

test("changes within a frame make one snapshot, sent only while the view is inline", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions } = recordingActions(store)
  pageWith(store, [row(1, 4)])
  const unmount = mountInlineBridge(store, actions, page.transport)
  await page.frame()
  expect(page.shown).toHaveLength(0)

  store.setState({ view: "inline" })
  pageWith(store, [row(1, 4), row(5, 8)])
  pageWith(store, [row(1, 4), row(5, 12)])
  await page.frame()
  expect(page.shown).toHaveLength(1)
  expect(page.shown[0]?.sections).toHaveLength(2)

  // Nothing the snapshot is made of changed.
  store.setState({ activeBlock: 3 })
  await page.frame()
  expect(page.shown).toHaveLength(1)

  pageWith(store, [row(1, 3), row(4, 12)])
  await page.frame()
  expect(page.shown).toHaveLength(2)
  expect((page.shown[1]?.seq ?? 0) > (page.shown[0]?.seq ?? 0)).toBe(true)

  store.setState({ view: "sidebar" })
  expect(page.hidden).toEqual([7])
  expect(page.disconnected).toEqual([7])
  unmount()
})

// Section 5 open with two points; the first point's explore bullets are open.
const openSectionState = (store: PanelStore): void => {
  pageWith(store, [row(1, 4), row(5, 12)])
  store.setState({
    compact: new Map([
      [
        5,
        {
          error: null,
          parts: [
            [
              { range: { end: 6, start: 6 }, text: "First point" },
              { range: { end: 8, start: 7 }, text: "Second point" },
            ],
          ],
          status: "ready",
        },
      ],
    ]),
    expanded: new Set([5]),
    explore: new Map([["5/0.0", { bullets: [], error: null, status: "ready" }]]),
    exploring: new Set(["5/0.0"]),
    view: "inline",
  })
}

test("intents from the page become store actions, and only for the page on screen", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions, calls } = recordingActions(store)
  openSectionState(store)
  const unmount = mountInlineBridge(store, actions, page.transport)
  await page.frame()
  page.deliver(intentEvent({ kind: "toggle-section", start: 5 }))
  page.deliver(intentEvent({ kind: "explore", path: "5/0.1" }))
  page.deliver(intentEvent({ kind: "collapse", path: "5/0.0" }))
  page.deliver(intentEvent({ kind: "toggle-section", start: 1 }, "another-page"))
  page.deliver(intentEvent({ kind: "off", reason: "replaced" }, "another-page"))
  page.deliver(intentEvent({ kind: "off", reason: "replaced" }))
  expect(calls).toEqual(["toggle 5", "explore 5/0.1", "collapse 5/0.0", "view sidebar"])
  // The page restored itself, so the bridge does not ask it to.
  expect(page.hidden).toEqual([])
  unmount()
})

test("intents naming nothing the page was shown, or a state it is not in, do nothing", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions, calls } = recordingActions(store)
  openSectionState(store)
  const unmount = mountInlineBridge(store, actions, page.transport)
  await page.frame()
  page.deliver(intentEvent({ kind: "toggle-section", start: 3 }))
  page.deliver(intentEvent({ kind: "explore", path: "5/0.7" }))
  page.deliver(intentEvent({ kind: "explore", path: "1/0.0" }))
  page.deliver(intentEvent({ kind: "explore", path: "5/0.0/3" }))
  page.deliver(intentEvent({ kind: "explore", path: "5/0.0" }))
  page.deliver(intentEvent({ kind: "collapse", path: "5/0.1" }))
  expect(calls).toEqual([])
  page.deliver(intentEvent({ kind: "explore", path: "5/0.1" }))
  expect(calls).toEqual(["explore 5/0.1"])
  unmount()
})

test("a page that cannot show the snapshot sends the view back to the sidebar", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions, calls } = recordingActions(store)
  const transport: InlineTransport = {
    ...page.transport,
    show: () => Promise.resolve({ ok: false, reason: "stale" }),
  }
  pageWith(store, [row(1, 12)])
  store.setState({ view: "inline" })
  const unmount = mountInlineBridge(store, actions, transport)
  await page.frame()
  expect(calls).toEqual(["view sidebar"])
  unmount()
})

test("a late reply for another tab, or an Off from an earlier page, leaves the current view", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions, calls } = recordingActions(store)
  const replies: ((reply: InlineResponse) => void)[] = []
  const transport: InlineTransport = {
    ...page.transport,
    show: () => {
      const { promise, resolve } = Promise.withResolvers<InlineResponse>()
      replies.push(resolve)
      return promise
    },
  }
  pageWith(store, [row(1, 12)])
  store.setState({ view: "inline" })
  const unmount = mountInlineBridge(store, actions, transport)
  await settle(page)
  // The reader moves to another tab and turns inline view on there before tab 7 answers.
  store.setState({ tabId: 8 })
  await settle(page)
  replies[0]?.({ ok: false, reason: "stale" })
  await settle(page)
  expect(calls).toEqual([])
  expect(store.getState().view).toBe("inline")

  // Tab 8's page changes; an Off about the page it showed before is not about this one.
  replies[1]?.({ durationMs: 1, ok: true })
  await settle(page)
  calls.length = 0
  store.setState({
    page: { blocks, fingerprint: "b-2-3", state: "extracted", title: "T", url: "https://a.b/2" },
  })
  await settle(page)
  replies[2]?.({ durationMs: 1, ok: true })
  await settle(page)
  page.deliver(intentEvent({ kind: "off", reason: "replaced" }), 8)
  expect(calls).toEqual([])
  page.deliver(intentEvent({ kind: "off", reason: "user" }, "b-2-3"), 8)
  expect(calls).toEqual(["view sidebar"])
  unmount()
})

test("a bridge unmounted before its first frame sends nothing", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions } = recordingActions(store)
  pageWith(store, [row(1, 12)])
  store.setState({ view: "inline" })
  const unmount = mountInlineBridge(store, actions, page.transport)
  unmount()
  await page.frame()
  expect(page.shown).toEqual([])
  expect(page.disconnected).toEqual([])
})

test("a failed section's arrow retries its points, only while they have failed", async () => {
  const store = createPanelStore()
  const page = recorder()
  const { actions, calls } = recordingActions(store)
  openSectionState(store)
  const unmount = mountInlineBridge(store, actions, page.transport)
  await page.frame()
  page.deliver(intentEvent({ kind: "retry-points", start: 5 }))
  expect(calls).toEqual([])
  const compact = store.getState().compact.get(5)
  if (compact !== undefined) {
    store.setState({ compact: new Map([[5, { ...compact, status: "error" }]]) })
  }
  await page.frame()
  page.deliver(intentEvent({ kind: "retry-points", start: 5 }))
  page.deliver(intentEvent({ kind: "retry-points", start: 1 }))
  expect(calls).toEqual(["retry 5"])
  unmount()
})
