import { cn } from "cn"
import { memo, useMemo } from "react"

import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"

import { COPY_LINE, CopyButton, CopySpace } from "./copy"
import { childPath, nodeDepth } from "./explore-path"
import type { ExplorePath } from "./explore-path"
import { withInlineCode } from "./inline-text"
import { ErrorNotice } from "./notice"
import { useActions, usePanel } from "./panel-context"
import { Dot, FOCUS_STOP, FOLD, GROUP, GUIDE, LINE, SkeletonRow, useTreeItem } from "./tree-row"
import { followOnEnter, webURL } from "./web-link"

type ExploreRowProps = {
  /** The node this bullet was explored from. */
  readonly parent: ExplorePath
  readonly index: number
  /** Its words are still being written. */
  readonly arriving: boolean
  /** Its parent is open; see `Points`. */
  readonly live: boolean
}

const ExploreRowView = ({ arriving, index, live, parent }: ExploreRowProps) => {
  const bullet = usePanel((state) => state.explore.get(parent)?.bullets[index])
  const path = childPath(parent, index)
  const open = usePanel((state) => state.exploring.has(path))
  const { collapse, explore } = useActions()
  const { focus, props } = useTreeItem(path)
  const text = useMemo(() => withInlineCode(bullet?.text ?? "", arriving), [bullet?.text, arriving])
  if (bullet === undefined) {
    return null
  }
  const href = bullet.link === undefined ? undefined : webURL(bullet.link.url)
  const handleOpenChange = (): void => (open ? collapse(path) : explore(path))
  // The row's text does nothing to the page; from the keyboard, Enter follows its source.
  const handleKeyDown = followOnEnter(href)
  return (
    <Collapsible
      onOpenChange={handleOpenChange}
      open={open}
      render={
        <li
          className={GUIDE}
          data-osz-depth={live ? nodeDepth(path) : undefined}
          data-osz-path={live ? path : undefined}
          data-osz-row={live ? "explore" : undefined}
          role="none"
        />
      }
    >
      <div className={`${LINE} ${COPY_LINE}`}>
        <Dot
          action={open ? "collapse" : "explore"}
          focus={focus}
          label={open ? "Collapse" : "Expand"}
          open={open}
          variant="search"
        />
        <div
          {...props}
          aria-expanded={props === null ? undefined : open}
          className={`${FOCUS_STOP} min-w-0 flex-1 text-pretty`}
          onKeyDown={handleKeyDown}
          role="treeitem"
          tabIndex={props?.tabIndex ?? -1}
        >
          <CopySpace />
          {text}
          {href === undefined || bullet.link === undefined ? null : (
            <>
              {" "}
              <a
                className="text-muted-foreground decoration-muted-foreground/40 hover:text-foreground hover:decoration-foreground/60 underline underline-offset-[3px] transition-[color,text-decoration-color] duration-150 ease-out"
                data-osz-part="link"
                href={href}
                rel="noopener noreferrer"
                tabIndex={-1}
                target="_blank"
              >
                {bullet.link.title}
              </a>
            </>
          )}
        </div>
        <CopyButton id={path} />
      </div>
      <CollapsibleContent className={FOLD}>
        <ExploreBullets live={live && open} path={path} />
      </CollapsibleContent>
    </Collapsible>
  )
}

// Memoized and subscribed to its own bullet, so words arriving for one leave the others alone.
const ExploreRow = memo(ExploreRowView)

/**
 * What the web adds to a point or to one of its explore bullets: the children of `path`.
 *
 * The model searches the web before it writes anything, which takes several seconds, so an open
 * node says so from the click, with a way to stop. Web bullets are known by their links.
 */
const EXPLORE_SKELETONS: readonly (readonly string[])[] = [
  ["w-11/12", "w-3/5"],
  ["w-5/6", "w-1/2"],
  ["w-3/4"],
]

const STAGGER_MS = 75

export const ExploreBullets = ({
  live,
  path,
}: {
  readonly path: ExplorePath
  readonly live: boolean
}) => {
  const status = usePanel((state) => state.explore.get(path)?.status ?? "idle")
  const count = usePanel((state) => state.explore.get(path)?.bullets.length ?? 0)
  const error = usePanel((state) => state.explore.get(path)?.error ?? null)
  const { explore } = useActions()
  // Open with nothing yet asked of the model is the moment of the click. Staggered placeholder
  // subnodes hold the space until the first bullets start streaming in.
  const searching = status === "idle" || status === "searching"

  return (
    <ul
      // A narrow panel would leave deep text a few words wide, so levels step in less there
      // (the guide line stays under the parent's dot): from depth 3 below 360 px, and past depth 4
      // below 480 px.
      className={cn(GROUP, "max-[360px]:pl-0", { "max-[480px]:pl-0": nodeDepth(path) >= 4 })}
      data-osz-explore-status={live ? status : undefined}
      data-osz-parent={live ? path : undefined}
      role="none"
    >
      {Array.from({ length: count }, (_, index) => (
        <ExploreRow
          arriving={status === "streaming" && index === count - 1}
          index={index}
          key={childPath(path, index)}
          live={live}
          parent={path}
        />
      ))}
      {searching
        ? EXPLORE_SKELETONS.map((widths, index) => (
            <SkeletonRow delayMs={index * STAGGER_MS} key={widths.join(" ")} widths={widths} />
          ))
        : null}
      {/* A search the reader stopped is not a failure: what arrived stays, and searching again
          starts over. */}
      {error?.kind === "cancelled" ? (
        <li className="text-muted-foreground flex items-center gap-2 py-0.5 pl-7.5" role="none">
          <span className="min-w-0 flex-1">Stopped</span>
          <Button
            data-osz-action="retry-explore"
            onClick={() => explore(path)}
            size="sm"
            variant="ghost"
          >
            Search again
          </Button>
        </li>
      ) : null}
      {status === "error" && error !== null && error.kind !== "cancelled" ? (
        <li className="py-1 pr-2 pl-7.5" role="none">
          <ErrorNotice error={error} retry={() => explore(path)} retryAction="retry-explore" />
        </li>
      ) : null}
      {status === "ready" && count === 0 ? (
        <li className="text-muted-foreground py-0.5 pl-7.5" role="none">
          Nothing more found on the web.
        </li>
      ) : null}
    </ul>
  )
}
