import { describe, expect, test } from "bun:test"

import { errorFromDetails, failure } from "@semantic-explorer/chatgpt/errors"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createStore } from "zustand/vanilla"

import { App } from "./app"
import { pointPath } from "./explore-path"
import { PanelContext } from "./panel-context"
import { Points } from "./points"
import { createPanelStore } from "./store"
import type { PanelState } from "./store"

const unused = (): never => {
  throw new Error("Rendering should not invoke a panel action")
}

const render = (state: Partial<PanelState>, compact = false): string => {
  const store = createStore<PanelState>()(() => ({
    ...createPanelStore().getInitialState(),
    ...state,
  }))
  const actions = {
    collapse: unused,
    explore: unused,
    openPage: unused,
    outline: unused,
    prepareCopy: unused,
    retry: unused,
    retryCompact: unused,
    retryRelated: unused,
    saveSetting: unused,
    scrollTo: unused,
    signIn: unused,
    signOut: unused,
    stop: unused,
    setView: unused,
    stopExplore: unused,
    stopRelated: unused,
    toggleSettings: unused,
    toggle: unused,
    zoomIn: unused,
    zoomOut: unused,
  }
  return renderToStaticMarkup(
    createElement(
      PanelContext,
      { value: { actions, store } },
      compact ? createElement(Points, { start: 1 }) : createElement(App)
    )
  )
}

describe("panel notices", () => {
  test("a settings persistence failure is visible next to the pickers", () => {
    const account = {
      accountId: "a",
      canCallModels: true,
      label: "Account",
      state: "signed-in",
    } as const
    const models = [
      {
        defaultReasoningEffort: null,
        description: null,
        displayName: "Model",
        reasoningEfforts: [],
        serviceTiers: [],
        slug: "model",
      },
    ]
    const alert = /<p [^>]*role="alert">Your settings could not be saved.<\/p>/u
    expect(render({ account, models })).not.toMatch(alert)
    expect(render({ account, models, settingsSaveFailed: true })).toMatch(alert)
  })

  test("closed and discarded tabs keep the restricted status and explain what happened", () => {
    const account = {
      accountId: "a",
      canCallModels: true,
      label: "Account",
      state: "signed-in",
    } as const
    for (const [reason, message] of [
      ["closed", "This tab was closed."],
      ["discarded", "Activate this tab to read it again."],
    ] as const) {
      const html = render({ account, page: { reason, state: "restricted" } })
      expect(html).toContain('data-osz-status="restricted"')
      expect(html).toContain(message)
      expect(html).not.toContain("Chrome Web Store")
    }
  })

  test("an existing account sees pending and failed reconsent, once", () => {
    const account = {
      accountId: "account",
      canCallModels: false,
      label: "Account",
      state: "signed-in",
    } as const
    const pending = render({ account, signIn: { phase: "pending" } })
    expect(pending).toContain("Finish signing in")
    const error = failure("access-denied")
    for (const subject of [account, { state: "signed-out" }] as const) {
      const failed = render({ account: subject, signIn: { error, phase: "failed" } })
      expect(failed.split(error.message)).toHaveLength(2)
    }
  })

  test("a compact failure offers the action for its error", () => {
    const limit = errorFromDetails({
      code: "subscription_sharing_usage_limit_exceeded",
      param: null,
      requestId: null,
      serverMessage: null,
      status: 429,
    })
    const compactError = (error: typeof limit): string =>
      render({ compact: new Map([[1, { error, parts: [], status: "error" }]]) }, true)

    expect(compactError(limit)).toContain('href="https://chatgpt.com/settings/usage"')
    expect(compactError(limit)).toContain('data-osz-action="retry-compact"')
    expect(compactError(limit)).toContain("Usage limit reached")
    expect(compactError(failure("signed-out"))).toContain('data-osz-action="sign-in"')
    expect(compactError(failure("network"))).toContain('data-osz-action="retry-compact"')
  })
})

// A section of an outline that is being written.
const row = (start: number, gist: string, gistStatus: "streaming" | "done") => ({
  end: start,
  final: true,
  gist,
  gistStatus,
  heading: `Section ${start}`,
  start,
  window: 1,
})

describe("the run's status line", () => {
  const account = {
    accountId: "a",
    canCallModels: true,
    label: "Account",
    state: "signed-in",
  } as const
  const running = (rows: ReturnType<typeof row>[], sectionsFound: boolean): string =>
    render({
      account,
      cache: "miss",
      outline: {
        keys: rows.map((one) => one.start),
        open: new Map(),
        rows: new Map(rows.map((one) => [one.start, one])),
      },
      page: {
        blocks: [],
        fingerprint: "f",
        state: "extracted",
        title: "Features | Vite",
        url: "u",
      },
      run: { state: "outlining" },
      sectionsFound,
    })

  test("shows loading and stop only before rows start streaming in", () => {
    const beforeRows = running([], false)
    expect(beforeRows).toContain("Finding sections")
    expect(beforeRows).toContain('data-osz-action="stop"')

    const streaming = running([row(1, "Half a", "streaming"), row(2, "", "streaming")], true)
    expect(streaming).not.toContain("Finding sections")
    expect(streaming).not.toContain('data-osz-action="stop"')
    expect(streaming).not.toContain('data-osz-action="regenerate"')
  })

  test("related pages searching shows Exploring… in the header with no skeletons, hides it while streaming, and dims inactive pages", () => {
    const base = {
      account,
      currentURL: "https://example.com/a",
      page: {
        blocks: [],
        fingerprint: "f",
        state: "extracted" as const,
        title: "Active Page",
        url: "https://example.com/a",
      },
      pageCollapsed: true,
      run: { state: "ready" as const },
      trail: [
        { gist: "Active gist", title: "Active Page", url: "https://example.com/a" },
        { gist: "Other gist", related: true, title: "Other Page", url: "https://example.com/b" },
      ],
    }
    const searching = render({ ...base, related: { error: null, status: "searching" } })
    const header = /<header[^>]*>[\s\S]*?<\/header>/u.exec(searching)?.[0] ?? ""
    expect(header).toContain("Exploring…")
    expect(header).toContain('data-osz-action="stop-related"')
    expect(searching).not.toContain("Finding related pages")
    expect(searching).not.toContain('data-slot="skeleton"')
    expect(searching).toContain('data-osz-related-status="searching"')
    expect(searching).toContain('data-osz-current="false"')
    expect(searching).toContain("opacity-50")

    const streaming = render({ ...base, related: { error: null, status: "streaming" } })
    expect(streaming).not.toContain("Exploring…")
    expect(streaming).not.toContain('data-osz-action="stop-related"')
  })

  test("root page node uses a minus when open, search pluses omit the halo, explore shows staggered skeletons, and copy has no hover border", () => {
    const html = render({
      account,
      compact: new Map([
        [
          1,
          {
            error: null,
            parts: [
              [
                { range: { end: 1, start: 1 }, text: "First point" },
                { range: { end: 2, start: 2 }, text: "Second point" },
              ],
            ],
            status: "ready",
          },
        ],
      ]),
      currentURL: "https://example.com/a",
      expanded: new Set([1]),
      explore: new Map([[pointPath(1, 0, 0), { bullets: [], error: null, status: "searching" }]]),
      exploring: new Set([pointPath(1, 0, 0)]),
      outline: {
        keys: [1],
        open: new Map(),
        rows: new Map([[1, row(1, "Gist", "done")]]),
      },
      page: {
        blocks: [],
        fingerprint: "f",
        state: "extracted",
        title: "Active Page",
        url: "https://example.com/a",
      },
      run: { state: "ready" },
      trail: [{ gist: "Active gist", title: "Active Page", url: "https://example.com/a" }],
    })
    const rootToggle = /<button[^>]*data-osz-action="zoom-out-page"[^>]*>[\s\S]*?<\/button>/u.exec(
      html
    )?.[0]
    expect(rootToggle).toContain("lucide-minus")
    expect(rootToggle).not.toContain("bg-muted-foreground/25")

    const searchToggle = /<button[^>]*data-osz-action="explore"[^>]*>[\s\S]*?<\/button>/u.exec(
      html
    )?.[0]
    expect(searchToggle).toContain("lucide-plus")
    expect(searchToggle).not.toContain("bg-muted-foreground/25")

    expect(html.match(/skeleton-stagger/gu)).toHaveLength(3)
    expect(html).not.toContain("Exploring…")
    expect(html).not.toContain("Searching the web")

    const copyButton = /<button[^>]*data-osz-action="copy"[^>]*>[\s\S]*?<\/button>/u.exec(html)?.[0]
    expect(copyButton).not.toContain("hover:border-border")
    expect(copyButton).not.toContain("hover:bg-foreground/8")
  })
})
