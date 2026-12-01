import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test"

import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"

import { PROTOCOL_VERSION } from "../messages"
import type { ContentRequest, ExtractResponse } from "../messages"
import { createPanelStore } from "./store"
import type { PanelStore } from "./store"
import { parseSwitches } from "./switches"

const event = <Args extends readonly object[]>() => {
  const listeners: ((...args: Args) => void)[] = []
  return {
    addListener: (listener: (...args: Args) => void) => listeners.push(listener),
    clear: () => {
      listeners.length = 0
    },
    emit: (...args: Args) => {
      for (const listener of listeners) {
        listener(...args)
      }
    },
  }
}

const values = new Map<string, string>()
// Where the panel sent its tab, oldest first.
const updates: { readonly tabId: number; readonly url: string }[] = []
const storageChanges = event<[Record<string, { newValue?: string }>]>()
const area = {
  get: (key: string) => Promise.resolve({ [key]: values.get(key) }),
  onChanged: storageChanges,
  remove: (key: string) => Promise.resolve(values.delete(key)),
  set: (entries: Record<string, string>) => {
    for (const [key, value] of Object.entries(entries)) {
      values.set(key, value)
      storageChanges.emit({ [key]: { newValue: value } })
    }
    return Promise.resolve()
  },
  setAccessLevel: () => Promise.resolve(),
}

const extraction = (id: number): ExtractResponse => ({
  blocks: [{ index: 1, kind: "text", level: 0, text: `Page ${id}` }],
  description: `What page ${id} is about.`,
  durationMs: 1,
  fingerprint: String(id),
  lang: "en",
  readiness: "ready",
  title: `Page ${id}`,
  url: `https://example.com/${id}`,
})

const active = event<[{ tabId: number; windowId: number }]>()
const query = Promise.withResolvers<{ id: number }[]>()
const pending = Promise.withResolvers<ExtractResponse>()
let reads = 0
let started = false
type Change = Parameters<Parameters<typeof chrome.tabs.onUpdated.addListener>[0]>[1]
const changes: ((id: number, change: Change, tab: { status: string }) => void)[] = []
const removals: ((id: number) => void)[] = []
const commands: string[] = []
const reconsents: boolean[] = []
let canStart = false
// When set, the worker's reply to a sign-out waits on this, as it does while revoking.
let revoking: PromiseWithResolvers<null> | null = null
// What a tab's page reads as, when a test has changed it, and reads a test is holding back.
const pages = new Map<number, ExtractResponse>()
// Tabs whose page is still loading.
const loadingTabs = new Set<number>()
const heldReads = new Map<number, PromiseWithResolvers<ExtractResponse>>()
// The waits for content the panel asked pages for, oldest first; a test answers each.
const waits: {
  readonly tabId: number
  readonly waitMs: number
  readonly reply: PromiseWithResolvers<ExtractResponse>
}[] = []
// How the model answers. Null leaves every request waiting until it is aborted.
let answer: (() => Response) | null = null
const modelSignals: AbortSignal[] = []
type Navigation = {
  readonly frameId: number
  readonly tabId: number
  readonly url: string
  readonly transitionQualifiers: readonly string[]
}
const committed = event<[Navigation]>()
const navigationStarted = event<[Omit<Navigation, "transitionQualifiers">]>()
const domReady = event<[Omit<Navigation, "transitionQualifiers">]>()
const historyUpdated = event<[Navigation]>()
const fakeChrome = {
  runtime: {
    onMessage: event<[]>(),
    sendMessage: (command: { type: string; reconsent?: boolean }) => {
      commands.push(command.type)
      if (command.reconsent !== undefined) {
        reconsents.push(command.reconsent)
      }
      if (command.type === "worker/sign-in" && canStart) {
        return Promise.resolve({ started: true })
      }
      if (command.type === "worker/sign-out" && revoking !== null) {
        return revoking.promise
      }
      return Promise.resolve(
        command.type === "worker/access-token" ? { ok: true, value: "test" } : null
      )
    },
  },
  storage: { local: area, session: area },
  tabs: {
    get: (id: number) =>
      Promise.resolve({
        status: loadingTabs.has(id) ? "loading" : "complete",
        url: (pages.get(id) ?? extraction(id)).url,
      }),
    onActivated: active,
    onRemoved: { addListener: (listener: (id: number) => void) => removals.push(listener) },
    onUpdated: { addListener: (listener: (typeof changes)[number]) => changes.push(listener) },
    query: () => {
      started = true
      return query.promise
    },
    update: (tabId: number, properties: { url: string }) => {
      updates.push({ tabId, url: properties.url })
      return properties.url.includes("refused")
        ? Promise.reject(new Error("No tab with that id"))
        : Promise.resolve({})
    },
    sendMessage: (id: number, message: ContentRequest) => {
      if (message.type === "content/ping") {
        return Promise.resolve({ installId: "test", protocol: PROTOCOL_VERSION })
      }
      if (message.type === "content/extract") {
        reads += 1
        const held = heldReads.get(id)
        if (held !== undefined) {
          return held.promise
        }
        return id === 20 ? pending.promise : Promise.resolve(pages.get(id) ?? extraction(id))
      }
      if (message.type === "content/await-content") {
        const reply = Promise.withResolvers<ExtractResponse>()
        waits.push({ reply, tabId: id, waitMs: message.waitMs })
        return reply.promise
      }
      return Promise.resolve({ enabled: true })
    },
  },
  webNavigation: {
    onBeforeNavigate: navigationStarted,
    onCommitted: committed,
    onDOMContentLoaded: domReady,
    onHistoryStateUpdated: historyUpdated,
    onReferenceFragmentUpdated: event<[Navigation]>(),
  },
  windows: { getCurrent: () => Promise.resolve({ id: 1 }) },
}

const requestStarted = Promise.withResolvers<AbortSignal>()
const fakeFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input)
  if (new URL(url).pathname.endsWith("/models")) {
    return Promise.resolve(
      Response.json({
        models: [
          { slug: "available", visibility: "list" },
          { slug: "second", visibility: "list" },
        ],
      })
    )
  }
  const signal = init?.signal
  if (!url.endsWith("/responses") || !signal) {
    throw new Error("Unexpected request")
  }
  requestStarted.resolve(signal)
  modelSignals.push(signal)
  if (answer !== null) {
    return Promise.resolve(answer())
  }
  const pendingResponse = Promise.withResolvers<Response>()
  signal.addEventListener(
    "abort",
    () => pendingResponse.reject(new DOMException("Cancelled", "AbortError")),
    {
      once: true,
    }
  )
  return pendingResponse.promise
}

const globals = {
  fetch: fakeFetch,
  chrome: fakeChrome,
  document: new EventTarget(),
  window: Object.assign(new EventTarget(), {
    cancelAnimationFrame: clearTimeout,
    clearTimeout,
    requestAnimationFrame: (task: () => void) => setTimeout(task, 0),
    setTimeout,
  }),
}

const originals = new Map(
  Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
)
const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks")

const restore = (
  target: typeof globalThis | Navigator,
  key: string,
  descriptor?: PropertyDescriptor
): void => {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor)
  } else {
    Reflect.deleteProperty(target, key)
  }
}

beforeAll(() => {
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: createInProcessLock() },
  })
})

beforeEach(() => {
  answer = null
  canStart = false
  revoking = null
  modelSignals.length = 0
  reconsents.length = 0
  pages.clear()
  loadingTabs.clear()
  heldReads.clear()
  waits.length = 0
  active.clear()
  committed.clear()
  navigationStarted.clear()
  domReady.clear()
  historyUpdated.clear()
  storageChanges.clear()
  changes.length = 0
  removals.length = 0
  values.clear()
})

afterAll(() => {
  for (const key of Object.keys(globals)) {
    restore(globalThis, key, originals.get(key))
  }
  restore(navigator, "locks", originalLocks)
})

test("tab activation wins over a stale startup query and discarded or closed targets drop pending reads", async () => {
  const { startPanel } = await import("./controller")
  const store = createPanelStore()
  const actions = startPanel(store, parseSwitches("?cache=0"))
  await Bun.sleep(0)
  expect(started).toBe(true)
  active.emit({ tabId: 10, windowId: 1 })
  query.resolve([{ id: 1 }])
  await Bun.sleep(0)
  expect(store.getState().tabId).toBe(10)
  expect(store.getState().page).toMatchObject({ fingerprint: "10" })

  for (const listener of changes) {
    listener(10, { discarded: true }, { status: "complete" })
  }
  expect(store.getState().page).toEqual({ reason: "discarded", state: "restricted" })
  active.emit({ tabId: 20, windowId: 1 })
  await Bun.sleep(0)
  expect(reads).toBe(2)
  for (const listener of removals) {
    listener(20)
  }
  pending.resolve(extraction(20))
  await Bun.sleep(0)
  expect(store.getState().tabId).toBeNull()
  expect(store.getState().page).toEqual({ reason: "closed", state: "restricted" })
  actions.signIn(false)
  await Bun.sleep(0)
  expect(store.getState().signIn).toMatchObject({ error: { kind: "unavailable" }, phase: "failed" })
})

test("the panel obtains SDK credentials from the worker", async () => {
  const { createExtensionSession } = await import("../auth/extension-session")
  expect(await createExtensionSession().accessToken()).toEqual({ ok: true, value: "test" })
  expect(commands.at(-1)).toBe("worker/access-token")
})

test("an OAuth tab switch preserves the original click and a same-URL reload aborts the model stream", async () => {
  const { startPanel } = await import("./controller")
  const store = createPanelStore()
  canStart = true
  const actions = startPanel(store, parseSwitches("?cache=0"))
  await Bun.sleep(0)
  active.emit({ tabId: 11, windowId: 1 })
  const clickedAt = Date.now()
  await area.set({
    "action.click.1": JSON.stringify({ at: clickedAt, tabId: 11 }),
  })
  await Bun.sleep(0)
  expect(store.getState().page).toMatchObject({ fingerprint: "11" })
  expect(values.has("action.click.1")).toBe(false)
  expect(performance.getEntriesByName("osz:run-start").at(-1)).toMatchObject({
    detail: { clickedAt },
  })
  actions.signIn(false)
  active.emit({ tabId: 12, windowId: 1 })
  await Bun.sleep(0)
  active.emit({ tabId: 11, windowId: 1 })
  await Bun.sleep(0)
  await area.set({
    "chatgpt.credentials": JSON.stringify({
      accessToken: "test",
      clientId: "client",
      earliestRefreshAt: null,
      expiresAt: Date.now() + 3_600_000,
      identity: { email: null, name: null, sub: "account" },
      refreshToken: null,
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  })
  const response = await requestStarted.promise
  expect(store.getState().account).toMatchObject({ accountId: "account" })
  expect(store.getState().models.map((model) => model.slug)).toEqual(["available", "second"])
  expect(store.getState().run.state).toBe("outlining")
  committed.emit({ frameId: 0, tabId: 11, url: "https://example.com/11", transitionQualifiers: [] })
  expect(store.getState().outline.keys).toEqual([])
  expect(response.aborted).toBe(true)
})

const signedIn = (): Promise<void> =>
  area.set({
    "chatgpt.credentials": JSON.stringify({
      accessToken: "test",
      clientId: "client",
      earliestRefreshAt: null,
      expiresAt: Date.now() + 3_600_000,
      identity: { email: null, name: null, sub: "account" },
      refreshToken: null,
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  })

// A completed response whose whole text is `text`.
const responding = (text: string): Response =>
  new Response(
    [
      { delta: text, type: "response.output_text.delta" },
      { response: { usage: { input_tokens: 1, output_tokens: 1 } }, type: "response.completed" },
    ]
      .map((streamed) => `data: ${JSON.stringify(streamed)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } }
  )

// A complete response outlining a one-block page.
const outlined = (): Response => responding("## 1 · Heading\ngist: A gist.\n")

const click = (tabId: number): Promise<void> =>
  area.set({ "action.click.1": JSON.stringify({ at: Date.now(), tabId }) })

// Resolves once `check` holds, and fails the test when it has not within a second.
const settled = async (check: () => boolean, tries = 200): Promise<void> => {
  if (check()) {
    return
  }
  if (tries === 0) {
    throw new Error("The panel did not get there")
  }
  await Bun.sleep(5)
  await settled(check, tries - 1)
}

const open = async (tabId: number, search: string) => {
  const { startPanel } = await import("./controller")
  const { panelStatus } = await import("./status")
  const store = createPanelStore()
  const actions = startPanel(store, parseSwitches(search))
  await Bun.sleep(0)
  active.emit({ tabId, windowId: 1 })
  const status = (): string => panelStatus(store.getState()).status
  return { actions, status, store }
}

test("a click's run survives a redirect hop, with the click it came from", async () => {
  await signedIn()
  const { status, store } = await open(31, "?cache=0")
  await settled(() => status() === "idle")
  // The click arrives, and the page it was made on is replaced while it is still being read.
  heldReads.set(31, Promise.withResolvers())
  const before = modelSignals.length
  await click(31)
  await Bun.sleep(5)
  committed.emit({
    frameId: 0,
    tabId: 31,
    url: "https://example.com/31/landed",
    transitionQualifiers: [],
  })
  heldReads.get(31)?.resolve(extraction(31))
  heldReads.delete(31)
  await Bun.sleep(5)
  expect(modelSignals.length).toBe(before)
  expect(store.getState().page.state).toBe("extracting")

  for (const listener of changes) {
    listener(31, { status: "complete" }, { status: "complete" })
  }
  await settled(() => status() === "outlining" && modelSignals.length === before + 1)
  expect(performance.getEntriesByName("osz:run-start").at(-1)).toMatchObject({
    detail: { clickedAt: expect.any(Number) },
  })
})

test("a URL change inside the document keeps the run for the same content and drops it for other content", async () => {
  await signedIn()
  const { actions, status, store } = await open(32, "?cache=0")
  await settled(() => status() === "idle")
  actions.outline()
  await settled(() => status() === "outlining" && modelSignals.length === 1)

  // The site strips its query string: another URL, the same content.
  pages.set(32, { ...extraction(32), url: "https://example.com/32?clean=1" })
  historyUpdated.emit({
    frameId: 0,
    tabId: 32,
    transitionQualifiers: [],
    url: "https://example.com/32?clean=1",
  })
  await Bun.sleep(600)
  expect(status()).toBe("outlining")
  expect(modelSignals[0]?.aborted).toBe(false)
  expect(store.getState().page).toMatchObject({ url: "https://example.com/32?clean=1" })

  // The app moves to another route and renders it: other content under another path.
  pages.set(32, { ...extraction(320), url: "https://example.com/elsewhere" })
  historyUpdated.emit({
    frameId: 0,
    tabId: 32,
    transitionQualifiers: [],
    url: "https://example.com/elsewhere",
  })
  await Bun.sleep(600)
  expect(store.getState().page).toMatchObject({ fingerprint: "320" })
  expect(modelSignals[0]?.aborted).toBe(true)
  // Nobody asked for an outline of the new route.
  expect(status()).toBe("idle")
  expect(modelSignals.length).toBe(1)
})

test("a cache hit ends the click's request, so a model change offers the page", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(33, "")
  await settled(() => status() === "idle")
  await click(33)
  await settled(() => status() === "ready")
  expect(store.getState().cache).toBe("miss")
  expect(modelSignals.length).toBe(1)

  await click(33)
  await settled(() => store.getState().cache === "hit" && status() === "ready")
  expect(modelSignals.length).toBe(1)

  // Nothing is cached under the other model, and nothing is owed to the click any more.
  actions.saveSetting("model", "second")
  await settled(() => store.getState().cache === "miss" && status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(1)

  actions.saveSetting("model", "available")
  await settled(() => store.getState().cache === "hit" && status() === "ready")
})

test("a response with no outline in it is a failed run that is not cached", async () => {
  await signedIn()
  answer = () => responding("I could not find anything to outline.")
  const { actions, status, store } = await open(35, "")
  await settled(() => status() === "idle")
  actions.outline()
  await settled(() => status() === "error")
  expect(store.getState().run).toMatchObject({ error: { kind: "invalid-response" } })
  expect(store.getState().outline.keys).toEqual([])

  // Trying again asks the model again: nothing was cached to come back as a hit.
  answer = outlined
  actions.retry()
  await settled(() => status() === "ready")
  expect(store.getState().cache).toBe("miss")
  expect(modelSignals.length).toBe(2)
})

test("signing in again after the API refused the sign-in resumes the click's run", async () => {
  await signedIn()
  canStart = true
  answer = () => Response.json({ detail: "Could not validate credentials" }, { status: 401 })
  const { actions, status, store } = await open(34, "?cache=0")
  await settled(() => status() === "idle")
  await click(34)
  await settled(() => status() === "error")
  expect(store.getState().run).toMatchObject({ error: { kind: "signed-out" } })

  // The same account signs in again: the worker reports the attempt, then saves the credentials.
  actions.signIn(false)
  await area.set({ "signIn.status": JSON.stringify({ phase: "pending" }) })
  answer = outlined
  await signedIn()
  await area.set({ "signIn.status": JSON.stringify({ phase: "idle" }) })
  await settled(() => status() === "ready")
  expect(modelSignals.length).toBe(2)
  expect(reconsents).toEqual([false])
})

test("a refusal for lack of permission asks for consent again, and afterwards offers the page", async () => {
  await signedIn()
  canStart = true
  answer = () => Response.json({ detail: "Not permitted" }, { status: 403 })
  const { actions, status, store } = await open(36, "?cache=0")
  await settled(() => status() === "idle")
  // Asked for with the button, not a toolbar click, so nothing resumes by itself afterwards.
  actions.outline()
  await settled(() => status() === "error")
  expect(store.getState().run).toMatchObject({ error: { kind: "not-permitted" } })

  // The control beside a not-permitted error asks for consent again, whatever the stored scopes say.
  actions.signIn(true)
  await area.set({ "signIn.status": JSON.stringify({ phase: "pending" }) })
  await signedIn()
  await settled(() => status() === "idle")
  expect(reconsents).toEqual([true])
  expect(modelSignals.length).toBe(1)
})

test("signing out shows at once while the worker is still revoking, and a new sign-in shows at once too", async () => {
  await signedIn()
  revoking = Promise.withResolvers()
  const { actions, status, store } = await open(37, "?cache=0")
  await settled(() => status() === "idle")

  actions.signOut()
  await Bun.sleep(5)
  // The worker has cleared the credentials and is trying to revoke the token; it has not replied.
  values.delete("chatgpt.credentials")
  storageChanges.emit({ "chatgpt.credentials": {} })
  expect(store.getState().account).toEqual({ state: "signed-out" })
  expect(status()).toBe("signed-out")

  // The user signs straight back in, with the sign-out command still unanswered.
  await signedIn()
  await settled(() => store.getState().account.state === "signed-in")
  await settled(() => status() === "idle")
  expect(commands.filter((command) => command === "worker/sign-out")).toHaveLength(1)
})

test("open sections belong to their page, so showing a page never asks the model for anything", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(41, "")
  const compactOf = (): string | undefined => store.getState().compact.get(1)?.status
  const shows = async (tabId: number): Promise<void> => {
    active.emit({ tabId, windowId: 1 })
    await settled(() => store.getState().tabId === tabId && status() === "ready")
  }
  await settled(() => status() === "idle")
  await click(41)
  await settled(() => status() === "ready")
  // The reader opens the section with a click: one request for its points.
  actions.toggle(1)
  await settled(() => compactOf() === "ready")
  expect(modelSignals.length).toBe(2)
  // The retelling is saved with the cached outline a moment after it shows.
  await Bun.sleep(20)

  // Another page starts with every section closed, however the last one was left.
  active.emit({ tabId: 42, windowId: 1 })
  await settled(() => store.getState().tabId === 42 && status() === "idle")
  expect(store.getState().expanded.size).toBe(0)
  await click(42)
  await settled(() => status() === "ready")
  expect(store.getState().expanded.size).toBe(0)
  expect(modelSignals.length).toBe(3)

  // Its points fail, so it is left open with nothing cached for them.
  answer = () => Response.json({ detail: "Busy" }, { status: 503 })
  actions.toggle(1)
  await settled(() => compactOf() === "error")
  expect(modelSignals.length).toBe(4)

  // Back on the first page the open section's points are cached, so it comes back as it was left.
  await shows(41)
  expect(store.getState().cache).toBe("hit")
  expect([...store.getState().expanded]).toEqual([1])
  expect(compactOf()).toBe("ready")

  // The second page comes back closed: opening its section again would mean a request.
  await shows(42)
  expect(store.getState().cache).toBe("hit")
  expect(store.getState().expanded.size).toBe(0)
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(4)
})

test("explored nodes belong to their page too: only a click explores, and only cached ones come back open", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(51, "")
  const exploreOf = (path: string): string | undefined => store.getState().explore.get(path)?.status
  const shows = async (tabId: number): Promise<void> => {
    active.emit({ tabId, windowId: 1 })
    await settled(() => store.getState().tabId === tabId && status() === "ready")
  }
  await settled(() => status() === "idle")
  await click(51)
  await settled(() => status() === "ready")
  const before = modelSignals.length

  // Opening the section asks for its points and never for anything beyond the page.
  actions.toggle(1)
  await settled(() => store.getState().compact.get(1)?.status === "ready")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 1)
  expect(store.getState().exploring.size).toBe(0)
  expect(store.getState().explore.size).toBe(0)

  // A click on a point explores it: one request.
  answer = () => responding("- A detail from elsewhere [Source](https://example.org/a)\n")
  actions.explore("1/0.0")
  await settled(() => exploreOf("1/0.0") === "ready")
  expect(modelSignals.length).toBe(before + 2)
  expect(store.getState().explore.get("1/0.0")?.bullets).toEqual([
    { link: { title: "Source", url: "https://example.org/a" }, text: "A detail from elsewhere" },
  ])
  // Saved with the cached outline a moment after it shows.
  await Bun.sleep(20)

  // A bullet below it fails, so nothing is cached for it, and nothing can be opened below it.
  answer = () => Response.json({ detail: "Busy" }, { status: 503 })
  actions.explore("1/0.0/0")
  await settled(() => exploreOf("1/0.0/0") === "error")
  expect(modelSignals.length).toBe(before + 3)
  actions.explore("1/0.0/0/0")
  expect(store.getState().exploring.has("1/0.0/0/0")).toBe(false)

  // Another page starts with nothing explored.
  active.emit({ tabId: 52, windowId: 1 })
  await settled(() => store.getState().tabId === 52 && status() === "idle")
  expect(store.getState().exploring.size).toBe(0)
  expect(store.getState().explore.size).toBe(0)

  // Back on the first page the explored point comes back open, from the cache, and the failed
  // bullet below it comes back closed: opening it again would mean a request.
  await shows(51)
  expect(store.getState().cache).toBe("hit")
  expect([...store.getState().exploring]).toEqual(["1/0.0"])
  expect(exploreOf("1/0.0")).toBe("ready")
  expect(exploreOf("1/0.0/0")).toBeUndefined()
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 3)
})

test("only zooming out asks for the pages beside this one, and only once when no related results exist yet", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(61, "")
  const shows = async (tabId: number): Promise<void> => {
    active.emit({ tabId, windowId: 1 })
    await settled(() => store.getState().tabId === tabId && status() === "ready")
  }
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  // Showing the page asks for nothing.
  expect(store.getState().related.status).toBe("idle")
  await click(61)
  await settled(() => status() === "ready")
  const before = modelSignals.length

  answer = () => responding("- A neighbour. [Next](https://example.org/next)\n")
  actions.zoomOut()
  expect(store.getState().pageCollapsed).toBe(true)
  await settled(() => store.getState().related.status === "ready")
  expect(modelSignals.length).toBe(before + 1)
  // Zooming in keeps the pages, and zooming out again asks for nothing.
  actions.zoomIn()
  actions.zoomOut()
  actions.zoomIn()
  await Bun.sleep(20)
  expect(store.getState().trail.map((node) => node.url)).toEqual([
    "https://example.com/61",
    "https://example.org/next",
  ])
  expect(modelSignals.length).toBe(before + 1)

  // Another page starts zoomed in with nothing found; coming back restores the pages expanded.
  active.emit({ tabId: 62, windowId: 1 })
  await settled(() => store.getState().tabId === 62 && status() === "idle")
  expect(store.getState().related.status).toBe("idle")
  expect(store.getState().pageCollapsed).toBe(false)
  await shows(61)
  expect(store.getState().cache).toBe("hit")
  expect(store.getState().pageCollapsed).toBe(false)
  expect(store.getState().related.status).toBe("ready")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 1)

  // Visiting a related page and minimizing it does not fetch more related pages when results exist.
  navigate(61, "https://example.org/next", 63)
  await settled(() => store.getState().currentURL === "https://example.org/next")
  await settled(() => status() === "idle")
  actions.zoomOut()
  expect(store.getState().pageCollapsed).toBe(true)
  await Bun.sleep(20)
  expect(store.getState().related.status).toBe("idle")
  expect(modelSignals.length).toBe(before + 1)
})

test("pages found beside a page before its first outline are kept with that outline, not searched again", async () => {
  await signedIn()
  answer = () => responding("- A neighbour. [Next](https://example.org/beside)\n")
  const { actions, status, store } = await open(131, "")
  await settled(() => status() === "idle")
  const before = modelSignals.length
  actions.zoomOut()
  await settled(() => store.getState().related.status === "ready")
  actions.zoomIn()
  expect(modelSignals.length).toBe(before + 1)

  answer = outlined
  actions.outline()
  await settled(() => status() === "ready")
  expect(store.getState().related.status).toBe("ready")
  await Bun.sleep(20)

  // Away and back: the page comes from the cache with its neighbours, and zooming out is free.
  navigate(131, "https://example.org/beside", 132)
  await settled(() => store.getState().currentURL === "https://example.org/beside")
  navigate(131, "https://example.com/131", 131)
  await settled(() => store.getState().cache === "hit")
  actions.zoomOut()
  await Bun.sleep(20)
  expect(store.getState().related.status).toBe("ready")
  expect(modelSignals.length).toBe(before + 2)
})

// The tab's document at `url` commits, showing the content of page `content`, from a navigation
// that set out for `from`.
const commitDocument = (
  tabId: number,
  url: string,
  content: number,
  transitionQualifiers: readonly string[] = [],
  from = url
): void => {
  pages.set(tabId, { ...extraction(content), url })
  navigationStarted.emit({ frameId: 0, tabId, url: from })
  committed.emit({ frameId: 0, tabId, transitionQualifiers, url })
}

const loaded = (tabId: number): void => {
  for (const listener of changes) {
    listener(tabId, { status: "complete" }, { status: "complete" })
  }
}

// The tab goes to `url`, showing the content of page `content`, as a link, Back or the panel does.
const navigate = (
  tabId: number,
  url: string,
  content: number,
  transitionQualifiers: readonly string[] = [],
  from = url
): void => {
  commitDocument(tabId, url, content, transitionQualifiers, from)
  loaded(tabId)
}

const trailOf = (store: PanelStore): string[] => store.getState().trail.map((node) => node.url)

test("opening a page node goes there and outlines it once; Back shows the page left as it was, with no request", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(71, "")
  await settled(() => status() === "idle")
  await click(71)
  await settled(() => status() === "ready")
  actions.toggle(1)
  await settled(() => store.getState().compact.get(1)?.status === "ready")
  answer = () => responding("- A neighbour. [Next](https://example.org/next)\n")
  actions.zoomOut()
  await settled(() => store.getState().related.status === "ready")
  expect(trailOf(store)).toEqual(["https://example.com/71", "https://example.org/next"])
  await Bun.sleep(20)
  const before = modelSignals.length

  // Only a page in the trail, other than the current one, is opened.
  actions.openPage("https://example.org/unknown")
  actions.openPage("https://example.com/71")
  expect(updates.filter((update) => update.tabId === 71)).toEqual([])
  actions.openPage("https://example.org/next#somewhere")
  expect(updates.filter((update) => update.tabId === 71)).toEqual([
    { tabId: 71, url: "https://example.org/next" },
  ])

  // The tab gets there: the click outlines that page, once.
  answer = outlined
  navigate(71, "https://example.org/next", 72)
  await settled(() => store.getState().currentURL === "https://example.org/next")
  await settled(() => status() === "ready")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 1)
  expect(trailOf(store)).toEqual(["https://example.com/71", "https://example.org/next"])
  expect(store.getState().trail[1]?.title).toBe("Page 72")

  // Back: the page left comes back from the cache, sections open as they were, zoomed in.
  navigate(71, "https://example.com/71", 71)
  await settled(() => store.getState().currentURL === "https://example.com/71")
  await settled(() => status() === "ready")
  expect(store.getState().cache).toBe("hit")
  expect([...store.getState().expanded]).toEqual([1])
  expect(store.getState().compact.get(1)?.status).toBe("ready")
  expect(store.getState().pageCollapsed).toBe(false)
  expect(store.getState().related.status).toBe("ready")
  expect(trailOf(store)).toEqual(["https://example.com/71", "https://example.org/next"])
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 1)
})

test("a page reached by a link gets a node after the one before it, asks for nothing, and the trail outlives the panel", async () => {
  await signedIn()
  answer = outlined
  const { status, store } = await open(81, "")
  await settled(() => status() === "idle")
  store.setState({
    trail: [
      { gist: null, title: "Page 81", url: "https://example.com/81" },
      { gist: "Found.", title: "Found", url: "https://example.org/found" },
    ],
  })
  const before = modelSignals.length

  navigate(81, "https://example.org/elsewhere", 82)
  await settled(() => store.getState().currentURL === "https://example.org/elsewhere")
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(trailOf(store)).toEqual([
    "https://example.com/81",
    "https://example.org/elsewhere",
    "https://example.org/found",
  ])
  // Its own description stands as its gist until it is outlined.
  expect(store.getState().trail[1]).toEqual({
    gist: "What page 82 is about.",
    title: "Page 82",
    url: "https://example.org/elsewhere",
  })
  expect(modelSignals.length).toBe(before)

  // A panel opened again on the tab, as after a reload, shows the same trail.
  const again = await open(81, "")
  await settled(() => again.store.getState().currentURL === "https://example.org/elsewhere")
  await settled(() => trailOf(again.store).length === 3)
  expect(trailOf(again.store)).toEqual(trailOf(store))
  expect(modelSignals.length).toBe(before)
})

test("a panel that finds its tab before the account has loaded still saves the tab's trail", async () => {
  await signedIn()
  const { startPanel } = await import("./controller")
  const { panelStatus } = await import("./status")
  const first = createPanelStore()
  startPanel(first, parseSwitches("?tabId=86"))
  await settled(() => panelStatus(first.getState()).status === "idle")
  await Bun.sleep(20)

  expect(values.get("panel.trails")).toContain("https://example.com/86")
})

// What asked for the latest run start.
const trigger = (): string => {
  const entry = performance.getEntriesByName("osz:run-start").at(-1)
  return entry instanceof PerformanceMark ? String(entry.detail?.trigger) : "(no run start)"
}

test("each run start says what asked for it, and outlining keeps the page in inline view", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(91, "")
  await settled(() => status() === "idle")
  expect(trigger()).toBe("none")
  await click(91)
  await settled(() => status() === "ready")
  expect(trigger()).toBe("toolbar")

  actions.setView("inline")
  // Outlining the same page again keeps it in inline view.
  actions.outline()
  expect(store.getState().view).toBe("inline")
  await settled(() => status() === "ready")
  expect(store.getState().view).toBe("inline")

  // Another page, reached by a link, starts in the side panel, and nothing asked for its run.
  navigate(91, "https://example.org/other", 92)
  await settled(() => store.getState().currentURL === "https://example.org/other")
  await settled(() => status() === "idle")
  expect(trigger()).toBe("none")
  expect(store.getState().view).toBe("sidebar")
  actions.outline()
  await settled(() => status() === "ready")
  expect(trigger()).toBe("outline")
})

const commit = (url: string, qualifiers: readonly string[] = [], from: string | null = url) => ({
  from,
  qualifiers,
  url,
})

test("a click owed to a document is spent only on that document, once, while fresh", async () => {
  const { carryOwed } = await import("./controller")
  const preparation = {
    click: { at: 0 },
    fresh: false,
    quiet: true,
    run: true,
    trigger: "open-page",
  } as const
  const opened = { at: 1000, committed: false, preparation, to: "https://example.org/b" }

  expect(carryOwed(opened, commit("https://example.org/b#top"), 2000)).toMatchObject({
    committed: true,
    to: null,
  })
  expect(
    carryOwed(
      opened,
      commit("https://example.org/b2", ["server_redirect"], "https://example.org/b"),
      2000
    )
  ).not.toBeNull()
  // Another navigation the reader made before the opened page committed, redirected or not.
  expect(carryOwed(opened, commit("https://example.org/c"), 2000)).toBeNull()
  expect(
    carryOwed(
      opened,
      commit("https://example.org/d", ["server_redirect"], "https://example.org/c"),
      2000
    )
  ).toBeNull()
  expect(carryOwed(opened, commit("https://example.org/b"), 1000 + 15_000)).toBeNull()

  // A toolbar click goes to the next document, then only through redirects.
  const clicked = { ...opened, to: null }
  const landed = carryOwed(clicked, commit("https://example.org/any"), 2000)
  expect(landed).toMatchObject({ committed: true })
  expect(
    landed && carryOwed(landed, commit("https://example.org/hop", ["client_redirect"]), 2000)
  ).not.toBeNull()
  expect(landed && carryOwed(landed, commit("https://example.org/typed"), 2000)).toBeNull()
  // A redirect the page makes that then redirects on the server is still the page's; another
  // navigation that redirects is not.
  expect(
    landed &&
      carryOwed(
        landed,
        commit("https://example.org/hop2", ["client_redirect", "server_redirect"]),
        2000
      )
  ).not.toBeNull()
  expect(
    landed &&
      carryOwed(
        landed,
        commit("https://example.org/d", ["server_redirect"], "https://example.org/c"),
        2000
      )
  ).toBeNull()
})

test("a node's click is not spent by another navigation, a refused tab update or a later route", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(101, "?cache=0")
  await settled(() => status() === "idle")
  store.setState({
    trail: [
      { gist: null, title: "Page 101", url: "https://example.com/101" },
      { gist: "B.", title: "B", url: "https://example.org/b" },
      { gist: "Refused.", title: "Refused", url: "https://example.org/refused" },
      { gist: "Old.", title: "Old", url: "https://example.org/old" },
      { gist: "New.", title: "New", url: "https://example.org/new" },
    ],
  })
  const before = modelSignals.length

  // The reader opens B, then goes to C themselves before B commits: C is not outlined.
  actions.openPage("https://example.org/b")
  navigate(101, "https://example.org/c", 103)
  await settled(() => store.getState().currentURL === "https://example.org/c")
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before)
  expect(trailOf(store)).toContain("https://example.org/b")

  // Nor when where they went redirects on the server.
  actions.openPage("https://example.org/b")
  navigate(101, "https://example.org/e", 106, ["server_redirect"], "https://example.org/d")
  await settled(() => store.getState().currentURL === "https://example.org/e")
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before)
  expect(trigger()).toBe("none")

  // The tab refused to go: a later visit to that page by hand is not outlined either.
  actions.openPage("https://example.org/refused")
  await Bun.sleep(5)
  navigate(101, "https://example.org/refused", 104)
  await settled(() => store.getState().currentURL === "https://example.org/refused")
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before)

  // A server redirect of the opened page is the page: outlined once, and its node moves there,
  // here onto a node the trail already had, which is not left twice.
  actions.openPage("https://example.org/old")
  navigate(101, "https://example.org/new", 105, ["server_redirect"], "https://example.org/old")
  await settled(() => status() === "outlining" || status() === "ready")
  await settled(() => status() === "ready")
  expect(modelSignals.length).toBe(before + 1)
  expect(trailOf(store)).not.toContain("https://example.org/old")
  expect(trailOf(store).filter((url) => url === "https://example.org/new")).toEqual([
    "https://example.org/new",
  ])
})

test("a node's click outlines its page however slowly it loads, early when the load holds it up", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(111, "?cache=0")
  await settled(() => status() === "idle")
  store.setState({
    trail: [
      { gist: null, title: "Page 111", url: "https://example.com/111" },
      { gist: "Slow.", title: "Slow", url: "https://example.org/slow" },
      { gist: "Held.", title: "Held", url: "https://example.org/held" },
    ],
  })
  const before = modelSignals.length

  // The opened page commits at once and finishes loading long past the click's window.
  actions.openPage("https://example.org/slow")
  commitDocument(111, "https://example.org/slow", 112)
  setSystemTime(new Date(Date.now() + 60_000))
  try {
    loaded(111)
    await settled(() => status() === "ready")
  } finally {
    setSystemTime()
  }
  expect(trigger()).toBe("open-page")
  expect(modelSignals.length).toBe(before + 1)

  // Its DOM is ready but its load event is held up: it is read and outlined as it is, and
  // finishing the load later asks for nothing more.
  actions.openPage("https://example.org/held")
  commitDocument(111, "https://example.org/held", 113)
  domReady.emit({ frameId: 0, tabId: 111, url: "https://example.org/held" })
  await Bun.sleep(1000)
  expect(status()).toBe("extracting")
  await settled(() => status() === "ready", 400)
  expect(trigger()).toBe("open-page")
  loaded(111)
  await Bun.sleep(20)
  expect(status()).toBe("ready")
  expect(modelSignals.length).toBe(before + 2)
})

test("a page with nothing to outline that redirects on its own passes the click on; a page outlined for it does not", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(116, "?cache=0")
  await settled(() => status() === "idle")
  store.setState({
    trail: [
      { gist: null, title: "Page 116", url: "https://example.com/116" },
      { gist: "Gate.", title: "Gate", url: "https://example.org/gate" },
      { gist: "Said.", title: "Said", url: "https://example.org/said" },
    ],
  })
  const before = modelSignals.length

  // A meta refresh fires once the empty page has loaded and been read.
  actions.openPage("https://example.org/gate")
  commitDocument(116, "https://example.org/gate", 117)
  pages.set(116, { ...extraction(117), blocks: [], url: "https://example.org/gate" })
  loaded(116)
  await settled(() => status() === "empty")
  navigate(116, "https://example.org/inside", 118, ["client_redirect"])
  await settled(() => store.getState().currentURL === "https://example.org/inside")
  await settled(() => status() === "ready")
  expect(trigger()).toBe("open-page")
  expect(modelSignals.length).toBe(before + 1)

  actions.openPage("https://example.org/said")
  navigate(116, "https://example.org/said", 119)
  await settled(() => status() === "ready")
  navigate(116, "https://example.org/after", 120, ["client_redirect"])
  await settled(() => store.getState().currentURL === "https://example.org/after")
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 2)
})

test("a run started on a page still loading is not started again by its load long after the click", async () => {
  await signedIn()
  answer = outlined
  const { status } = await open(121, "?cache=0")
  await settled(() => status() === "idle")
  const before = modelSignals.length
  loadingTabs.add(121)
  await click(121)
  await settled(() => status() === "ready")
  expect(modelSignals.length).toBe(before + 1)

  // The page fills in and finishes loading a minute later.
  loadingTabs.delete(121)
  pages.set(121, { ...extraction(122), url: "https://example.com/121" })
  setSystemTime(new Date(Date.now() + 60_000))
  try {
    loaded(121)
    await Bun.sleep(20)
  } finally {
    setSystemTime()
  }
  expect(status()).not.toBe("outlining")
  expect(modelSignals.length).toBe(before + 1)
})

test("a run in progress does not carry over to another query of the same path with other content", async () => {
  await signedIn()
  answer = null
  const { actions, status } = await open(106, "?cache=0")
  await settled(() => status() === "idle")
  actions.outline()
  await settled(() => status() === "outlining")
  const before = modelSignals.length
  pages.set(106, { ...extraction(107), url: "https://example.com/106?id=2" })
  historyUpdated.emit({
    frameId: 0,
    tabId: 106,
    transitionQualifiers: [],
    url: "https://example.com/106?id=2",
  })
  await Bun.sleep(600)
  expect(status()).toBe("idle")
  expect(modelSignals.length).toBe(before)
})

test("another account signing in over the first one does not see the first one's trail", async () => {
  await signedIn()
  answer = outlined
  const { status, store } = await open(111, "")
  await settled(() => status() === "idle")
  store.setState({
    trail: [
      { gist: null, title: "Page 111", url: "https://example.com/111" },
      { gist: "Private.", title: "Seen by A", url: "https://example.org/a-only" },
    ],
  })
  await Bun.sleep(20)

  // Reconsent as someone else: the credentials are replaced without a signed-out moment.
  await area.set({
    "chatgpt.credentials": JSON.stringify({
      accessToken: "test-b",
      clientId: "client",
      earliestRefreshAt: null,
      expiresAt: Date.now() + 3_600_000,
      identity: { email: null, name: null, sub: "account-b" },
      refreshToken: null,
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  })
  await settled(() => {
    const { account } = store.getState()
    return account.state === "signed-in" && account.accountId === "account-b"
  })
  await settled(() => trailOf(store).length === 1)
  expect(trailOf(store)).toEqual(["https://example.com/111"])

  // A panel opened afterwards for B finds nothing of A's either.
  const again = await open(111, "")
  await settled(() => again.store.getState().account.state === "signed-in")
  await Bun.sleep(20)
  expect(trailOf(again.store)).not.toContain("https://example.org/a-only")
})

test("a sign-in finished in another window leaves points that failed for want of one to their Retry", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(121, "")
  await settled(() => status() === "idle")
  await click(121)
  await settled(() => status() === "ready")
  answer = () => Response.json({ detail: "Could not validate credentials" }, { status: 401 })
  actions.toggle(1)
  await settled(() => store.getState().compact.get(1)?.status === "error")
  expect(store.getState().compact.get(1)?.error?.kind).toBe("signed-out")
  actions.toggle(1)
  const before = modelSignals.length

  // Another window signs in again as the same account.
  answer = outlined
  await area.set({ "signIn.status": JSON.stringify({ phase: "pending" }) })
  await signedIn()
  await settled(() => store.getState().signIn.phase === "pending")
  await Bun.sleep(30)
  expect(modelSignals.length).toBe(before)
  expect(store.getState().compact.get(1)?.status).toBe("error")
})

// The page of `tabId` as a bot check shows it (`challenge`) or as a shell still rendering
// (`thin`), at the address of page `tabId`.
const unready = (tabId: number, readiness: "challenge" | "thin", content = tabId): void => {
  pages.set(tabId, { ...extraction(content), readiness, url: `https://example.com/${tabId}` })
}

test("a wait for content goes on only at the waited page, its server redirect or its own redirect", async () => {
  const { CONTENT_WAIT_MS, continuesWait } = await import("./controller")
  const wait = { at: 1000, page: "https://example.org/doi/abs/1" }
  const now = 2000
  // The check reloads the page, or posts its answer there with a token in the query.
  expect(continuesWait(wait, commit("https://example.org/doi/abs/1"), now)).toBe(true)
  expect(continuesWait(wait, commit("https://example.org/doi/abs/1?__cf_chl_tk=x"), now)).toBe(true)
  // The check page sends the tab on within its site, or the server redirects the waited page.
  expect(
    continuesWait(wait, commit("https://example.org/verified", ["client_redirect"]), now)
  ).toBe(true)
  expect(
    continuesWait(
      wait,
      commit(
        "https://example.org/doi/full/1",
        ["server_redirect"],
        "https://example.org/doi/abs/1"
      ),
      now
    )
  ).toBe(true)
  // A link elsewhere on the site, its redirect, another site, or anything after the deadline.
  expect(continuesWait(wait, commit("https://example.org/home"), now)).toBe(false)
  expect(
    continuesWait(
      wait,
      commit("https://example.org/b", ["server_redirect"], "https://example.org/a"),
      now
    )
  ).toBe(false)
  expect(
    continuesWait(wait, commit("https://elsewhere.example/doi/abs/1", ["client_redirect"]), now)
  ).toBe(false)
  expect(
    continuesWait(wait, commit("https://example.org/doi/abs/1"), wait.at + CONTENT_WAIT_MS)
  ).toBe(false)
})

test("a click on a bot check waits through the check's reload and outlines the page behind it once", async () => {
  const { CONTENT_WAIT_MS } = await import("./controller")
  await signedIn()
  answer = outlined
  const { status, store } = await open(131, "?cache=0")
  await settled(() => status() === "idle")
  unready(131, "challenge")
  const before = modelSignals.length
  await click(131)
  await settled(() => status() === "waiting")
  expect(store.getState().page).toEqual({ reason: "check", state: "waiting" })
  expect(waits.at(-1)?.waitMs).toBeGreaterThan(CONTENT_WAIT_MS - 1000)

  // The check passes and loads the page again at its own address, with a token in the query.
  // The old document's wait dies with it, and the new one is still waited for until it loads.
  commitDocument(131, "https://example.com/131?__cf_chl_tk=abc", 132)
  waits.at(-1)?.reply.reject(new Error("The message channel closed"))
  await Bun.sleep(5)
  expect(status()).toBe("waiting")
  expect(modelSignals.length).toBe(before)
  loaded(131)
  await settled(() => status() === "ready")
  expect(modelSignals.length).toBe(before + 1)
  expect(trigger()).toBe("toolbar")
  expect(store.getState().page).toMatchObject({ fingerprint: "132" })
})

test("a check that passes in place, or a shell that renders, is outlined from the wait's answer", async () => {
  await signedIn()
  answer = outlined
  const { status, store } = await open(141, "?cache=0")
  await settled(() => status() === "idle")
  const before = modelSignals.length

  // No new document: the page swaps the check for the article.
  unready(141, "challenge")
  await click(141)
  await settled(() => status() === "waiting")
  waits.at(-1)?.reply.resolve({ ...extraction(142), url: "https://example.com/141" })
  await settled(() => status() === "ready")
  expect(store.getState().page).toMatchObject({ fingerprint: "142" })
  expect(modelSignals.length).toBe(before + 1)

  // A shell: waited on for a short while, and a page that settles short is outlined as it is.
  unready(141, "thin", 143)
  await click(141)
  await settled(() => status() === "waiting")
  expect(store.getState().page).toEqual({ reason: "loading", state: "waiting" })
  expect(waits.at(-1)?.waitMs).toBeLessThanOrEqual(10_000)
  waits.at(-1)?.reply.resolve({ ...extraction(143), readiness: "thin" })
  await settled(() => status() === "ready")
  expect(store.getState().page).toMatchObject({ fingerprint: "143" })
  expect(modelSignals.length).toBe(before + 2)
})

test("a wait for content ends when the tab goes to another page or site, and outlines nothing", async () => {
  await signedIn()
  answer = outlined
  const { status, store } = await open(161, "?cache=0")
  await settled(() => status() === "idle")
  const before = modelSignals.length

  // A link to another page of the same site.
  unready(161, "challenge")
  await click(161)
  await settled(() => status() === "waiting")
  navigate(161, "https://example.com/other", 162)
  await settled(() => store.getState().currentURL === "https://example.com/other")
  await settled(() => status() === "idle")

  // Another site.
  unready(161, "challenge", 163)
  await click(161)
  await settled(() => status() === "waiting")
  navigate(161, "https://elsewhere.example/161", 164)
  await settled(() => store.getState().currentURL === "https://elsewhere.example/161")
  await settled(() => status() === "idle")

  // A route of a single-page app, while the check's own address changes keep the wait.
  unready(161, "challenge", 165)
  await click(161)
  await settled(() => status() === "waiting")
  const asked = waits.length
  pages.set(161, { ...extraction(165), readiness: "challenge", url: "https://example.com/161?t=1" })
  historyUpdated.emit({
    frameId: 0,
    tabId: 161,
    transitionQualifiers: [],
    url: "https://example.com/161?t=1",
  })
  await Bun.sleep(600)
  expect(status()).toBe("waiting")
  expect(waits.length).toBe(asked)
  pages.set(161, { ...extraction(166), url: "https://example.com/route" })
  historyUpdated.emit({
    frameId: 0,
    tabId: 161,
    transitionQualifiers: [],
    url: "https://example.com/route",
  })
  await settled(() => status() === "idle", 300)
  expect(store.getState().page).toMatchObject({ fingerprint: "166" })

  // Whatever the old documents' waits answer now is about nothing.
  for (const wait of waits) {
    wait.reply.resolve({ ...extraction(167), url: "https://example.com/161" })
  }
  await Bun.sleep(20)
  expect(status()).toBe("idle")
  expect(modelSignals.length).toBe(before)
})

test("Stop and the deadline end a wait without an outline, and asking again outlines the page as it is", async () => {
  const { CONTENT_WAIT_MS } = await import("./controller")
  await signedIn()
  answer = outlined
  const { actions, status } = await open(171, "?cache=0")
  await settled(() => status() === "idle")
  const before = modelSignals.length

  unready(171, "challenge")
  await click(171)
  await settled(() => status() === "waiting")
  actions.stop()
  await settled(() => status() === "idle")
  waits[0]?.reply.resolve({ ...extraction(172), url: "https://example.com/171" })
  await Bun.sleep(20)
  expect(status()).toBe("idle")
  expect(modelSignals.length).toBe(before)
  // The reader asks again: what is there is what they get.
  actions.outline()
  await settled(() => status() === "ready")
  expect(modelSignals.length).toBe(before + 1)

  // The deadline passes while the check is still up.
  unready(181, "challenge")
  active.emit({ tabId: 181, windowId: 1 })
  await settled(() => status() === "idle")
  await click(181)
  await settled(() => status() === "waiting")
  setSystemTime(new Date(Date.now() + CONTENT_WAIT_MS))
  try {
    waits.at(-1)?.reply.resolve({ ...extraction(181), readiness: "challenge" })
    await settled(() => status() === "idle")
  } finally {
    setSystemTime()
  }
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before + 1)
})

test("a short page with a cached outline shows it at once; only a read that would ask the model waits", async () => {
  await signedIn()
  answer = outlined
  const { status, store } = await open(201, "")
  await settled(() => status() === "idle")
  unready(201, "thin")
  // The first click waits for the page to settle, outlines it as it is, and caches that.
  await click(201)
  await settled(() => status() === "waiting")
  waits.at(-1)?.reply.resolve({ ...extraction(201), readiness: "thin" })
  await settled(() => status() === "ready")
  await Bun.sleep(20)
  const asked = waits.length
  const before = modelSignals.length

  // Clicking again finds the outline cached: no wait, no request.
  await click(201)
  await settled(() => status() === "ready" && store.getState().cache === "hit")
  expect(waits.length).toBe(asked)
  expect(modelSignals.length).toBe(before)
})

test("prepareCopy expands unloaded sections without running web searches, and root toggle is disabled while busy", async () => {
  await signedIn()
  answer = null
  const { actions, status, store } = await open(211, "?cache=0")
  await settled(() => status() === "idle")
  actions.outline()
  await settled(() => status() === "outlining")

  // Collapsing the root node while outlining is ignored and never starts a related-pages search.
  actions.zoomOut()
  expect(store.getState().pageCollapsed).toBe(false)
  expect(store.getState().related.status).toBe("idle")

  actions.stop()
  await settled(() => status() === "error")

  // Outline a 2-block page into 2 sections.
  pages.set(211, {
    ...extraction(211),
    blocks: [
      { index: 1, kind: "text", level: 0, text: "First block." },
      { index: 2, kind: "text", level: 0, text: "Second block." },
    ],
  })
  answer = () =>
    responding("## 1..1 · First\ngist: First gist.\n## 2..2 · Second\ngist: Second gist.\n")
  actions.outline()
  await settled(() => status() === "ready")
  expect(store.getState().outline.keys).toEqual([1, 2])

  // Manually open and explore a point on the first section; leave the second unloaded.
  answer = () => responding("[1] Point one.\n")
  actions.toggle(1)
  await settled(() => store.getState().compact.get(1)?.status === "ready")
  answer = () => responding("- Web note. [Source](https://example.org/src)\n")
  actions.explore("1/0.0")
  await settled(() => store.getState().explore.get("1/0.0")?.status === "ready")

  // Copying the page expands and loads section 2 (no web search), keeping section 1's web note.
  const callsBeforeCopy = modelSignals.length
  answer = () => responding("[2] Point two.\n")
  const ok = await actions.prepareCopy("page")
  expect(ok).toBe(true)
  expect([...store.getState().expanded]).toEqual([1, 2])
  expect(store.getState().compact.get(2)?.status).toBe("ready")
  expect(modelSignals.length).toBe(callsBeforeCopy + 1)
  expect(store.getState().explore.has("2/0.0")).toBe(false)
  expect(store.getState().explore.get("1/0.0")?.status).toBe("ready")
})

test("signing out or opening another page mid-wait takes the click: the content arriving later outlines nothing", async () => {
  await signedIn()
  answer = outlined
  const { actions, status, store } = await open(191, "?cache=0")
  await settled(() => status() === "idle")
  const before = modelSignals.length

  unready(191, "challenge")
  await click(191)
  await settled(() => status() === "waiting")
  values.delete("chatgpt.credentials")
  storageChanges.emit({ "chatgpt.credentials": {} })
  await settled(() => status() === "signed-out")
  waits.at(-1)?.reply.resolve({ ...extraction(192), url: "https://example.com/191" })
  await Bun.sleep(20)
  await signedIn()
  await settled(() => status() === "idle")
  await Bun.sleep(20)
  expect(modelSignals.length).toBe(before)

  // A page node whose tab refuses to go: the wait it ended does not stay on screen.
  store.setState((state) => ({
    trail: [...state.trail, { gist: null, title: "Refused", url: "https://example.org/refused" }],
  }))
  await click(191)
  await settled(() => status() === "waiting")
  actions.openPage("https://example.org/refused")
  await settled(() => status() === "idle")
  waits.at(-1)?.reply.resolve({ ...extraction(193), url: "https://example.com/191" })
  await Bun.sleep(20)
  expect(status()).toBe("idle")
  expect(modelSignals.length).toBe(before)
})
