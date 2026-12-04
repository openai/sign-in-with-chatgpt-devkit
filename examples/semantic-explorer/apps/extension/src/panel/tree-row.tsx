import type { TreeInstance } from "@headless-tree/core"
import { cn } from "cn"
import { MinusIcon, PlusIcon, SquareIcon } from "lucide-react"
import { createContext, use } from "react"
import type { ReactNode, RefCallback } from "react"
import { useStore } from "zustand"
import type { StoreApi } from "zustand/vanilla"

import { CollapsibleTrigger } from "@/components/ui/collapsible"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"

/**
 * The outline's headless-tree instance, as the rows reach it. The tree knows only ids and which
 * of them are open; every row reads its own text from the panel's store.
 */
export type OutlineTree = {
  readonly tree: TreeInstance<string>
  /**
   * Counts the list's renders, each of which follows a change to the tree's state (focus,
   * opening, structure). Rows subscribe to it and select their own part of the tree.
   */
  readonly changes: StoreApi<{ readonly revision: number }>
}

/** Provided by the outline list. */
export const TreeContext = createContext<OutlineTree | null>(null)

// What the tree says about one row, as one value, so that a row renders again only when its own
// part of the tree's state changes and not whenever focus moves elsewhere. Empty while the row is
// not among the tree's visible items: before the tree has been built, or while it folds away.
//
// It leaves out the row's position and the size of its set, which change for every sibling when
// one is added, and would render every point of a section as each new one arrives. Chrome counts
// both from the treeitems' levels.
const placeOf = (tree: TreeInstance<string>, id: string): string => {
  const item = tree.getItemInstance(id)
  const { index, level } = item.getItemMeta()
  return index === -1 ? "" : `${level} ${item.isFocused()}`
}

/** The attributes that make a row's focus stop a treeitem. */
export type TreeItemProps = {
  readonly role: "treeitem"
  readonly "aria-level": number
  readonly "aria-expanded"?: boolean
  readonly tabIndex: 0 | -1
  readonly ref: RefCallback<HTMLElement>
  readonly onFocus: () => void
}

/** A row's place in the tree. */
export type TreeItem = {
  /** The props for the row's focus stop; null while it is not one of the tree's visible items. */
  readonly props: TreeItemProps | null
  /** Makes it the tree's focused row for the arrow keys, for a click on its caret. */
  readonly focus: () => void
}

/** The row `id`'s place in the tree, kept current as focus moves and rows open and close. */
export const useTreeItem = (id: string): TreeItem => {
  const outline = use(TreeContext)
  if (outline === null) {
    throw new Error("TreeContext is not provided")
  }
  const { changes, tree } = outline
  const place = useStore(changes, () => placeOf(tree, id))
  const item = tree.getItemInstance(id)
  const focus = (): void => item.setFocused()
  if (place === "") {
    return { focus, props: null }
  }
  const meta = item.getItemMeta()

  return {
    focus,
    props: {
      "aria-level": meta.level + 1,
      onFocus: focus,
      ref: item.registerElement,
      role: "treeitem",
      tabIndex: item.isFocused() ? 0 : -1,
    },
  }
}

/**
 * The vertical guide line on an open tree row: centered under the 24 px dot slot, starting just
 * below the dot/icon and running beside the row's gist or wrapped lines all the way down through
 * its children. Shown while Base UI marks the collapsible root `data-open`.
 */
export const GUIDE =
  "relative before:pointer-events-none before:absolute before:top-[calc(0.7em+1.25rem)] before:bottom-0 before:left-[calc(var(--spacing)*3-0.5px)] before:w-px before:bg-border before:opacity-0 before:transition-opacity before:duration-150 before:ease-out data-open:before:opacity-100 data-open:before:duration-200 dark:before:bg-foreground/15 motion-reduce:before:transition-none"

/**
 * A row's children: left offset aligning each child's 24 px dot/spinner hover target with the
 * parent's text column (`ml-3` + `pl-4.5` = `7.5` spacing units = `w-6` + `gap-1.5`). The right
 * padding leaves room for a focus ring, which the fold around the group would clip.
 */
export const GROUP = "ml-3 flex flex-col gap-1.5 pt-1 pr-1 pl-4.5"

/**
 * The part of a row that opens and closes. Base UI measures the content into
 * `--collapsible-panel-height` and marks the frames an opening starts and a closing ends on.
 */
export const FOLD =
  "h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out data-ending-style:h-0 data-ending-style:duration-150 data-starting-style:h-0 motion-reduce:transition-none"

/**
 * Meta drawn after a row's text from `data-meta`: smaller and quieter, and led by a space, which is
 * where the line breaks when it must. So the meta wraps by itself instead of carrying the text's
 * last word onto a line of its own, and when it wraps, its gap stays at the end of the line above
 * instead of indenting the line it starts. The meta itself has no spaces (`rangeLabel` joins its
 * dash), so it never splits.
 */
export const META =
  "after:pl-1 after:text-[max(12px,0.75rem)] after:text-muted-foreground/70 after:content-['_'_attr(data-meta)]"

/**
 * A note under a row's text (a section's gist, a page's), with its meta (a range, a host) drawn
 * after it from an attribute (see `META`). A step smaller than the row's text, in `em`, so the
 * reader's font size scales it; the meta keeps its own size. A section still waiting for its gist
 * shows a placeholder line where the gist will be, pulsing like `SkeletonRow`, as wide as the row's
 * `--placeholder-width` says, and no meta until the gist starts.
 */
export const GIST = `${META} text-muted-foreground text-[0.9375em] leading-[1.375] text-pretty empty:after:pl-0 in-data-[osz-gist-status=streaming]:empty:after:hidden in-data-[osz-gist-status=streaming]:empty:before:inline-block in-data-[osz-gist-status=streaming]:empty:before:h-[0.75em] in-data-[osz-gist-status=streaming]:empty:before:w-(--placeholder-width,80%) in-data-[osz-gist-status=streaming]:empty:before:rounded-md in-data-[osz-gist-status=streaming]:empty:before:bg-muted-foreground/15 in-data-[osz-gist-status=streaming]:empty:before:align-middle in-data-[osz-gist-status=streaming]:empty:before:content-[''] in-data-[osz-gist-status=streaming]:empty:before:motion-safe:animate-pulse`

/** A row's first line: the dot's slot, then the text. */
export const LINE = "flex items-start gap-1.5 py-0.5"

/** The slot a row's dot sits in: 24 px wide, one text line tall, so the text column never moves. */
export const DOT_SLOT = "flex h-[1.4em] w-6 shrink-0 items-center justify-center"

/**
 * The look of a row's focus stop: a 2 px ring for keyboard focus only. The box steps 2 px left
 * into the gap with as much padding, so the text stays on its column, the ring clears the first
 * glyph by 2 px, and its outer edge stays clear of a closed dot's halo. The row's own 2 px of
 * vertical padding holds the ring, so a fold never clips it, and the group's right padding holds
 * it on the right.
 */
export const FOCUS_STOP =
  "-ml-0.5 rounded-sm pl-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

/**
 * The look of a row whose focus stop is one part of a larger target, such as a section's heading
 * over its gist: the same ring, round the whole target. The focus stop itself takes `outline-none`.
 */
export const FOCUS_WITHIN =
  "-ml-0.5 rounded-sm pl-0.5 has-focus-visible:ring-2 has-focus-visible:ring-ring/50"

// The dot's hit area: a 24 px circle, tinted under the pointer, ringed only in keyboard focus.
const DOT_BUTTON =
  "flex size-6 items-center justify-center rounded-full outline-none transition-[background-color,opacity,scale] duration-150 ease-out hover:bg-foreground/8 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40 motion-safe:active:scale-[0.96]"

// A closed row's dot sits in this halo.
const HALO = "bg-muted-foreground/25 dark:bg-muted-foreground/20"

// The dot itself. `here` marks the row for what the page shows: the same dot at full strength and
// nothing else, so it never reads as a selection.
const dotClass = (here: boolean): string =>
  cn("block size-1.5 rounded-full", here ? "bg-foreground" : "bg-foreground/60")

const searchTone = (here: boolean): string => (here ? "text-foreground" : "text-foreground/60")

const toggleGlyph = (variant: "dot" | "search", here: boolean, open: boolean): ReactNode => {
  if (variant !== "search") {
    return <span className={dotClass(here)} />
  }
  const className = cn("size-3 stroke-[2]", searchTone(here))
  return open ? (
    <MinusIcon aria-hidden="true" className={className} />
  ) : (
    <PlusIcon aria-hidden="true" className={className} />
  )
}

/**
 * A row's toggle, which opens and closes it. Regular rows show a dot (in a soft halo when closed,
 * plain when open); web-search rows (`variant="search"`) show a bare plus when closed and a minus
 * when open, with only the hover circle around them. Under the pointer and in keyboard focus it is
 * a circle of 24 px. It is not a focus stop: the keyboard opens and closes rows with the arrow
 * keys on the row's text.
 */
export const Dot = ({
  action,
  disabled = false,
  focus,
  here = false,
  label,
  open,
  variant = "dot",
}: {
  readonly action: string
  readonly disabled?: boolean
  readonly label: string
  readonly open: boolean
  readonly focus: () => void
  readonly here?: boolean
  readonly variant?: "dot" | "search"
}) => (
  <span className={DOT_SLOT}>
    <CollapsibleTrigger
      aria-label={label}
      className={DOT_BUTTON}
      data-osz-action={action}
      disabled={disabled}
      onClick={focus}
      tabIndex={-1}
    >
      <span
        className={cn("flex size-3.5 items-center justify-center rounded-full", {
          [HALO]: variant === "dot" && !open,
        })}
      >
        {toggleGlyph(variant, here, open)}
      </span>
    </CollapsibleTrigger>
  </span>
)

/**
 * The dot of a row that opens elsewhere rather than in place (a page of the trail): a closed
 * row's dot, as a button of its own.
 */
export const ClosedDot = ({
  action,
  disabled = false,
  label,
  onClick,
}: {
  readonly action: string
  readonly disabled?: boolean
  readonly label: string
  readonly onClick: () => void
}) => (
  <span className={DOT_SLOT}>
    <button
      aria-label={label}
      className={DOT_BUTTON}
      data-osz-action={action}
      disabled={disabled}
      onClick={onClick}
      tabIndex={-1}
      type="button"
    >
      <span className={cn(HALO, "flex size-3.5 items-center justify-center rounded-full")}>
        <span className={dotClass(false)} />
      </span>
    </button>
  </span>
)

/**
 * A loading spinner that reveals a stop icon on hover (or keyboard focus) at the exact same size
 * so nothing reflows, and stops the pending operation when clicked.
 */
export const StopSpinner = ({
  action,
  className,
  onClick,
}: {
  readonly action: string
  readonly onClick: () => void
  readonly className?: string
}) => (
  <button
    aria-label="Stop"
    className={cn(
      "group/stop text-muted-foreground hover:bg-foreground/8 hover:text-foreground focus-visible:ring-ring/50 relative flex size-6 shrink-0 items-center justify-center rounded-full transition-[color,background-color,scale] duration-150 ease-out outline-none focus-visible:ring-3 motion-safe:active:scale-[0.96]",
      className
    )}
    data-osz-action={action}
    onClick={onClick}
    type="button"
  >
    <Spinner
      aria-hidden="true"
      className="size-3.5 transition-[opacity,scale] duration-150 ease-out group-hover/stop:scale-75 group-hover/stop:opacity-0 group-focus-visible/stop:scale-75 group-focus-visible/stop:opacity-0 motion-reduce:transition-none"
    />
    <SquareIcon
      aria-hidden="true"
      className="absolute size-2.5 scale-75 fill-current opacity-0 transition-[opacity,scale] duration-150 ease-out group-hover/stop:scale-100 group-hover/stop:opacity-100 group-focus-visible/stop:scale-100 group-focus-visible/stop:opacity-100 motion-reduce:transition-none"
    />
  </button>
)

/**
 * A row standing for something under way before results start streaming, such as a web search: a
 * hover-to-stop spinner where the dot would be and the status words where the text would be.
 */
export const PendingRow = ({
  children,
  onStop,
  stopAction,
}: {
  readonly children: ReactNode
  readonly stopAction: string
  readonly onStop: () => void
}) => (
  <li className={cn(LINE, "text-muted-foreground")} role="none">
    <span className={DOT_SLOT}>
      <StopSpinner action={stopAction} onClick={onStop} />
    </span>
    <span className="min-w-0 flex-1">{children}</span>
  </li>
)

/**
 * Where rows will be before their words arrive: lines of text's height, starting exactly where
 * the text will, so nothing moves sideways when it comes.
 */
export const SkeletonRow = ({
  delayMs,
  widths,
}: {
  readonly delayMs?: number
  readonly widths: readonly string[]
}) => (
  <li
    aria-hidden="true"
    className={cn(LINE, delayMs !== undefined && "skeleton-stagger")}
    style={delayMs === undefined ? undefined : { animationDelay: `${delayMs}ms` }}
  >
    <span className={DOT_SLOT}>
      <span className="bg-muted-foreground/25 size-1.5 rounded-full" />
    </span>
    <span className="min-w-0 flex-1">
      {widths.map((width) => (
        <span className="flex h-[1.4em] items-center" key={width}>
          <Skeleton className={cn("h-[0.75em]", width)} />
        </span>
      ))}
    </span>
  </li>
)
