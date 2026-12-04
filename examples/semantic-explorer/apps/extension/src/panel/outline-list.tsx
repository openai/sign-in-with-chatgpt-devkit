import { hotkeysCoreFeature, syncDataLoaderFeature } from "@headless-tree/core"
import type { Updater } from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import { useShallow } from "zustand/react/shallow"
import { createStore } from "zustand/vanilla"

import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"

import { CopyButton, CopySpace, CopyStatus, COPY_LINE, useCopyFocusedRow } from "./copy"
import { childPath, pointPath } from "./explore-path"
import { withInlineCode } from "./inline-text"
import { isUnoutlined, PageNode, RelatedStatus, TrailRow } from "./page-node"
import { useActions, usePanel, usePanelStore } from "./panel-context"
import { Points, rangeLabel } from "./points"
import { isPageBusy } from "./store"
import type { PanelState } from "./store"
import { isSection, isTrail, PAGE, trailId, trailURL } from "./tree-ids"
import { Dot, FOCUS_WITHIN, FOLD, GIST, GUIDE, LINE, TreeContext, useTreeItem } from "./tree-row"
import type { OutlineTree } from "./tree-row"

// The tree's root, above the pages; the other ids are in `tree-ids`.
const ROOT = "root"

// The pages at the top of the tree, in trail order, as URLs. The current page is among them,
// first when the trail does not have it (a page that is not on the web).
const topLevel = (state: PanelState): string[] => {
  const urls = state.trail.map((node) => node.url)
  return state.currentURL !== null && urls.includes(state.currentURL)
    ? urls
    : [state.currentURL ?? "", ...urls]
}

// The ids under `id`, read from the store when the tree asks.
const childrenOf = (state: PanelState, id: string): string[] => {
  if (id === ROOT) {
    return topLevel(state).map((url) => (url === state.currentURL ? PAGE : trailId(url)))
  }
  if (id === PAGE) {
    return state.outline.keys.map(String)
  }
  if (isTrail(id)) {
    return []
  }
  if (isSection(id)) {
    const start = Number(id)
    return (state.compact.get(start)?.parts ?? []).flatMap((points, part) =>
      points.map((_, index) => pointPath(start, part, index))
    )
  }
  return (state.explore.get(id)?.bullets ?? []).map((_, index) => childPath(id, index))
}

// Everything about the tree's shape that the tree can see, as one string: the sections, and how
// many children each open row has. Text arriving changes none of it, so it never rebuilds the tree.
const structureOf = (state: PanelState): string => {
  const shown = [
    `${state.pageCollapsed} ${state.currentURL ?? ""} ${state.trail.map((node) => node.url).join(" ")}`,
    state.outline.keys.join(" "),
  ]
  for (const start of state.expanded) {
    const counts = state.compact.get(start)?.parts.map((points) => points.length)
    shown.push(`${start}:${counts?.join(".") ?? ""}`)
  }
  for (const path of state.exploring) {
    shown.push(`${path}:${state.explore.get(path)?.bullets.length ?? 0}`)
  }
  return shown.join("|")
}

const isUpdater = <T,>(next: Updater<T>): next is (old: T) => T => typeof next === "function"

const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches

type SectionProps = {
  /** The row's key: the section's first block. */
  readonly start: number
  /** The row's 1-based position in page order. */
  readonly position: number
}

const SectionView = ({ position, start }: SectionProps) => {
  const row = usePanel((state) => state.outline.rows.get(start))
  const expanded = usePanel((state) => state.expanded.has(start))
  const active = usePanel((state) => {
    const shown = state.outline.rows.get(start)
    const at = state.activeBlock
    return shown !== undefined && at !== null && at >= shown.start && at <= shown.end
  })
  const { scrollTo, toggle } = useActions()
  const { focus, props } = useTreeItem(String(start))
  const item = useRef<HTMLLIElement>(null)
  const arriving = row?.gistStatus === "streaming"
  const heading = useMemo(() => withInlineCode(row?.heading ?? ""), [row?.heading])
  const gist = useMemo(() => withInlineCode(row?.gist ?? "", arriving), [row?.gist, arriving])

  useEffect(() => {
    // Keeps the bullet for what the reader is looking at on screen as the page scrolls. Not
    // while the pointer is over the panel: the reader is using it, and it must not move under
    // them. `nearest` leaves a bullet alone that is already in view.
    if (active && !document.documentElement.matches(":hover")) {
      item.current?.scrollIntoView({
        behavior: reducedMotion() ? "auto" : "smooth",
        block: "nearest",
      })
    }
  }, [active])

  if (row === undefined) {
    return null
  }
  const gistId = `gist-${start}`
  const handleOpenChange = (): void => toggle(start)
  const handleClick = (): void => scrollTo(row.start, row.end)

  return (
    <Collapsible
      onOpenChange={handleOpenChange}
      open={expanded}
      render={
        <li
          data-osz-active={active}
          data-osz-end={row.end}
          data-osz-gist-status={row.gistStatus}
          data-osz-level={expanded ? "compact" : "outline"}
          data-osz-movement={position}
          data-osz-row="movement"
          data-osz-start={row.start}
          data-osz-streaming={arriving}
          // Placeholders for gists not yet written vary in width from row to row.
          className={`${GUIDE} nth-[3n]:[--placeholder-width:68%] nth-[3n+2]:[--placeholder-width:60%]`}
          ref={item}
          role="none"
        />
      }
    >
      <div className={`${LINE} ${COPY_LINE}`}>
        <Dot
          action={expanded ? "zoom-out" : "zoom-in"}
          focus={focus}
          label={expanded ? "Collapse" : "Expand"}
          open={expanded}
          here={active}
        />
        {/* The heading is the row's focus stop and its link to the page; its hit area is
            stretched over the note under it. The note is the treeitem's description. */}
        <div className={`body relative min-w-0 flex-1 ${FOCUS_WITHIN}`}>
          <button
            {...props}
            aria-describedby={gistId}
            aria-expanded={props === null ? undefined : expanded}
            className="block w-full text-left font-medium outline-none after:absolute after:inset-0"
            data-osz-part="heading"
            onClick={handleClick}
            type="button"
          >
            <CopySpace />
            {heading}
          </button>
          {/* How much of the page the section stands for is drawn after the note from the
              attribute, so the note's text is the gist alone. It is a box of its own, so it wraps
              by itself rather than taking the gist's last word with it. Until the gist's first
              words arrive, a placeholder line stands where it will be, and the range waits. */}
          <p
            aria-hidden="true"
            className={GIST}
            data-osz-part="gist"
            data-meta={rangeLabel(row.start, row.end)}
            id={gistId}
          >
            {gist}
          </p>
        </div>
        <CopyButton id={String(start)} />
      </div>
      <CollapsibleContent className={FOLD}>
        <Points live={expanded} start={start} />
      </CollapsibleContent>
    </Collapsible>
  )
}

// Memoized and subscribed to its own row, so a gist delta renders one section and nothing else.
const Section = memo(SectionView)

/**
 * The page as a tree of bullets: one per section, in page order, each opening to its points, and
 * each point to what the web adds to it.
 *
 * headless-tree owns focus and the arrow keys, and is told the tree's shape and which rows are
 * open; the store stays the truth about what is open, because opening a row is what asks the
 * model for its children. The rows are drawn nested, from the store, and each reads its own text
 * from it, so text arriving renders one row and never this list.
 */
export const OutlineList = ({ notice }: { readonly notice: ReactNode }) => {
  const store = usePanelStore()
  // The key list changes only when a row is added or removed, so streaming text never renders this.
  const keys = usePanel((state) => state.outline.keys)
  const structure = usePanel(structureOf)
  const expanded = usePanel((state) => state.expanded)
  const exploring = usePanel((state) => state.exploring)
  const pageCollapsed = usePanel((state) => state.pageCollapsed)
  const unoutlined = usePanel(isUnoutlined)
  // The top level's URLs, the current page's among them; "" stands for a current page that is
  // not on the web.
  const pages = usePanel(useShallow(topLevel))
  const current = usePanel((state) => state.currentURL ?? "")
  const {
    collapse,
    explore,
    openPage,
    outline: outlinePage,
    toggle,
    zoomIn,
    zoomOut,
  } = useActions()
  const [focusedItem, setFocusedItem] = useState<string | null>(null)
  // The shape the tree was last built for.
  const built = useRef(structure)
  // One array per change of the open sets: the tree rebuilds whenever it gets a new one. A page
  // with no outline yet is closed, whatever `pageCollapsed` says, so Right goes into it.
  const expandedItems = useMemo(
    () => [
      ...(pageCollapsed || unoutlined ? [] : [PAGE]),
      ...Array.from(expanded, String),
      ...exploring,
    ],
    [expanded, exploring, pageCollapsed, unoutlined]
  )

  // The arrow keys open and close rows through the tree, which says what it wants open; the store
  // is told, and what it then holds comes back to the tree as `expandedItems`.
  const reconcile = (wanted: readonly string[]): void => {
    const want = new Set(wanted)
    const state = store.getState()
    // Going into a page with no outline outlines it. It is not open, so leaving it out of `want`
    // is not a zoom out. While an operation is running on the page node, ignore toggle requests.
    if (!isPageBusy(state)) {
      if (isUnoutlined(state)) {
        if (want.has(PAGE)) {
          zoomIn()
          outlinePage()
        }
      } else if (want.has(PAGE) === state.pageCollapsed) {
        if (state.pageCollapsed) {
          zoomIn()
        } else {
          zoomOut()
        }
      }
    }
    for (const start of state.expanded) {
      if (!want.has(String(start))) {
        toggle(start)
      }
    }
    for (const path of state.exploring) {
      if (!want.has(path)) {
        collapse(path)
      }
    }
    for (const id of want) {
      if (isTrail(id)) {
        openPage(trailURL(id))
      } else if (isSection(id) && !state.expanded.has(Number(id))) {
        toggle(Number(id))
      } else if (!(isSection(id) || isTrail(id) || id === PAGE || state.exploring.has(id))) {
        explore(id)
      }
    }
  }

  const tree = useTree<string>({
    dataLoader: {
      getChildren: (id) => childrenOf(store.getState(), id),
      getItem: (id) => id,
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature],
    // Right opens a row, or steps into one that is open. Held down it does not repeat: opening a
    // point is a web search, and a held key would open one point after another. The key is named
    // again because headless-tree matches keys on the override alone.
    hotkeys: { expandOrDown: { canRepeat: false, hotkey: "ArrowRight" } },
    getItemName: (item) => item.getId(),
    // Every node can be gone into; for a page other than the current one, that is opening it.
    isItemFolder: () => true,
    rootItemId: ROOT,
    setExpandedItems: (next) => reconcile(isUpdater(next) ? next(expandedItems) : next),
    setFocusedItem,
    state: { expandedItems, focusedItem },
  })

  useCopyFocusedRow(tree)

  const outline = useMemo<OutlineTree>(
    () => ({ changes: createStore(() => ({ revision: 0 })), tree }),
    [tree]
  )
  // The list renders whenever the tree's state changes, and then each row checks its own part of
  // it. A new shape is built first; building renders the list again, and that render tells them.
  useLayoutEffect(() => {
    if (built.current !== structure) {
      built.current = structure
      tree.rebuildTree()
      return
    }
    outline.changes.setState(({ revision }) => ({ revision: revision + 1 }))
  })

  return (
    <TreeContext value={outline}>
      <ol
        aria-label="Outline"
        className="dark:text-foreground/90 flex flex-col gap-2.5 px-2"
        ref={tree.registerElement}
        role="tree"
      >
        {pages.map((url) =>
          url === current ? (
            <Fragment key={PAGE}>
              <PageNode>
                {notice}
                <ol className="tree flex flex-col gap-2.5" role="none">
                  {keys.map((start, index) => (
                    <Section key={start} position={index + 1} start={start} />
                  ))}
                </ol>
              </PageNode>
              <RelatedStatus />
            </Fragment>
          ) : (
            <TrailRow key={url} url={url} />
          )
        )}
      </ol>
      <CopyStatus />
    </TreeContext>
  )
}
