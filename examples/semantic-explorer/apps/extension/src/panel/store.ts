import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { Model } from "@semantic-explorer/chatgpt/models"
import type { Block } from "@semantic-explorer/outline/block"
import type { ExploreBullet } from "@semantic-explorer/outline/explore-parser"
import { createStore } from "zustand/vanilla"
import type { StoreApi } from "zustand/vanilla"

import type { SignInStatus } from "../auth/sign-in-status"
import { NO_USAGE } from "../pipeline/model-stream"
import type { TokenUsage } from "../pipeline/model-stream"
import { NO_SAVED_SETTINGS } from "../settings/settings"
import type { SavedSettings } from "../settings/settings"
import type { CompactState } from "./compact-rows"
import type { ExplorePath } from "./explore-path"
import { NO_ROWS } from "./outline-rows"
import type { OutlineRows } from "./outline-rows"
import type { PageNode } from "./trail"

/** Who is signed in, as far as the panel knows. */
export type AccountState =
  | { readonly state: "loading" }
  | { readonly state: "signed-out" }
  | {
      readonly state: "signed-in"
      /** The account's email, or its name, for display. */
      readonly label: string
      readonly accountId: string
      /** False when the user signed in without allowing plan usage. */
      readonly canCallModels: boolean
    }

/** What a page's content is being waited for: a bot check to pass, or the page to render it. */
export type WaitReason = "check" | "loading"

/** The page in the target tab, as extracted. */
export type PageState =
  | { readonly state: "extracting" }
  /**
   * A click asked for an outline and the page is not showing its content yet: a bot check stands
   * in front of it, or it is still rendering its text.
   */
  | { readonly state: "waiting"; readonly reason: WaitReason }
  /** The tab closed, was discarded, or shows a page extensions cannot read. */
  | { readonly state: "restricted"; readonly reason?: "closed" | "discarded" }
  | { readonly state: "empty" }
  | {
      readonly state: "extracted"
      readonly url: string
      readonly title: string
      readonly fingerprint: string
      readonly blocks: readonly Block[]
    }

/** Where the outline of the current page stands. */
export type RunState =
  | { readonly state: "none" }
  | { readonly state: "outlining" }
  | { readonly state: "ready" }
  /** Some or all of it failed. Rows that arrived stay on screen. */
  | { readonly state: "error"; readonly error: ChatGPTError }

/** What is known beyond the page about one point or explore bullet. */
export type ExploreState = {
  /**
   * `idle` until asked for, `searching` from the click until the first text (the model searches
   * the web first), `streaming` while bullets arrive.
   */
  readonly status: "idle" | "searching" | "streaming" | "ready" | "error"
  /** The bullets in order. A bullet's identity changes only when that bullet changes. */
  readonly bullets: readonly ExploreBullet[]
  /** Why the request failed, when `status` is `error`. */
  readonly error: ChatGPTError | null
}

/**
 * How the search for the pages beside the current one stands. The pages themselves go into
 * `trail` as they arrive, right after the current page's node.
 */
export type RelatedState = {
  /**
   * `idle` until the reader first zooms out, `searching` from then until the first text (the
   * model searches the web first), `streaming` while pages arrive.
   */
  readonly status: "idle" | "searching" | "streaming" | "ready" | "error"
  /** Why the request failed, when `status` is `error`. */
  readonly error: ChatGPTError | null
}

/** Where the outline is shown: in the side panel, or inside the page itself. */
export type View = "sidebar" | "inline"

/** Everything the panel shows. */
export type PanelState = {
  readonly account: AccountState
  readonly signIn: SignInStatus
  /** The account's models in the server's order. Empty until a list has been cached. */
  readonly models: readonly Model[]
  readonly saved: SavedSettings
  readonly settingsSaveFailed: boolean
  /** Whether the account and settings are disclosed. */
  readonly settingsOpen: boolean
  /** Cumulative token usage recorded for the signed-in account. */
  readonly usage: TokenUsage
  /**
   * The tab's pages, in the order the tree shows them at its top level: pages the reader has been
   * to in this tab, and pages found beside them. Kept across the tab's navigations.
   */
  readonly trail: readonly PageNode[]
  /** The node of the tab's current page, as `PageNode.url`; null when it is not a web page. */
  readonly currentURL: string | null
  /** The tab the panel is about, once known. */
  readonly tabId: number | null
  readonly page: PageState
  /** Whether the current page's outline came from the cache, once looked up. */
  readonly cache: "hit" | "miss" | null
  readonly run: RunState
  /**
   * Whether every window of the run has its headings, so the number of sections is known and
   * what remains is gists. False while sections are still being found.
   */
  readonly sectionsFound: boolean
  readonly outline: OutlineRows
  /** Each section's points, by row key. */
  readonly compact: ReadonlyMap<number, CompactState>
  /**
   * The sections whose points are open, by row key. They belong to the page on screen: a page
   * newly shown has none open, so that showing a page never asks the model for points nobody
   * asked for.
   */
  readonly expanded: ReadonlySet<number>
  /** What was found beyond the page for each explored node, by path. */
  readonly explore: ReadonlyMap<ExplorePath, ExploreState>
  /**
   * The nodes whose explore bullets are open, by path. Like `expanded`, they belong to the page on
   * screen, so no explore request is ever made without a click.
   */
  readonly exploring: ReadonlySet<ExplorePath>
  /**
   * Whether the page's own node, the root of the tree, is collapsed, so that the pages beside it
   * show in place of its outline. Zooming out is the only thing that asks for them.
   */
  readonly pageCollapsed: boolean
  /** The pages beside this one, once asked for. They stay when the page is expanded again. */
  readonly related: RelatedState
  /** Where the outline of this page is shown. Every page starts in the side panel. */
  readonly view: View
  /** The block at the top of the page's viewport, while scroll sync reports it. */
  readonly activeBlock: number | null
  /** The most model requests in flight at once during the current run. */
  readonly maxInFlight: number
}

/** The panel's store. Components subscribe with selectors; the controller writes to it. */
export type PanelStore = StoreApi<PanelState>

/** The part of the state that is about one page. */
export type PageFields = Pick<
  PanelState,
  | "activeBlock"
  | "cache"
  | "compact"
  | "expanded"
  | "explore"
  | "exploring"
  | "outline"
  | "page"
  | "pageCollapsed"
  | "related"
  | "run"
  | "sectionsFound"
  | "view"
>

/** What the panel shows about a page before anything is known about it. */
export const NO_PAGE: PageFields = {
  activeBlock: null,
  cache: null,
  compact: new Map(),
  expanded: new Set(),
  explore: new Map(),
  exploring: new Set(),
  outline: NO_ROWS,
  page: { state: "extracting" },
  pageCollapsed: false,
  related: { error: null, status: "idle" },
  run: { state: "none" },
  sectionsFound: false,
  view: "sidebar",
}

/** Creates the panel's store in its starting state. */
export const createPanelStore = (): PanelStore =>
  createStore<PanelState>()(() => ({
    ...NO_PAGE,
    account: { state: "loading" },
    currentURL: null,
    maxInFlight: 0,
    models: [],
    saved: NO_SAVED_SETTINGS,
    settingsOpen: false,
    settingsSaveFailed: false,
    signIn: { phase: "idle" },
    tabId: null,
    trail: [],
    usage: NO_USAGE,
  }))

/** The node of the tab's current page, if the trail has one. */
export const currentNode = (state: PanelState): PageNode | undefined =>
  state.currentURL === null ? undefined : state.trail.find((node) => node.url === state.currentURL)

/**
 * Whether an operation is running on the root page node (outlining, waiting for content, or
 * searching for related pages), during which toggling the root node is disabled.
 */
export const isPageBusy = (state: PanelState): boolean =>
  state.run.state === "outlining" ||
  state.page.state === "extracting" ||
  state.page.state === "waiting" ||
  state.related.status === "searching" ||
  state.related.status === "streaming"
