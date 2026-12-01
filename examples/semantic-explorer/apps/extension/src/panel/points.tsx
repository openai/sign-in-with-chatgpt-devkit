import { formatRange } from "@semantic-explorer/outline/movement"
import { memo, useMemo } from "react"
import { useShallow } from "zustand/react/shallow"

import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible"

import { COPY_LINE, CopyButton, CopySpace } from "./copy"
import { ExploreBullets } from "./explore"
import { pointPath } from "./explore-path"
import { withInlineCode } from "./inline-text"
import { ErrorNotice } from "./notice"
import { useActions, usePanel } from "./panel-context"
import {
  Dot,
  SkeletonRow,
  FOCUS_STOP,
  FOLD,
  GROUP,
  GUIDE,
  LINE,
  META,
  useTreeItem,
} from "./tree-row"

/**
 * How a block range reads to a reader: `¶12–15`, or `¶22` for one block. Word joiners hold the
 * dash to its numbers, so a wrapping line never splits the range.
 */
export const rangeLabel = (start: number, end: number): string =>
  `¶${formatRange({ end, start }).replace("..", "\u2060–\u2060")}`

type PointProps = {
  readonly start: number
  readonly part: number
  readonly index: number
  /** Its words are still being written. */
  readonly arriving: boolean
  /** Its section is open; see `Points`. */
  readonly live: boolean
}

const PointView = ({ arriving, index, live, part, start }: PointProps) => {
  const point = usePanel((state) => state.compact.get(start)?.parts[part]?.[index])
  const path = pointPath(start, part, index)
  const open = usePanel((state) => state.exploring.has(path))
  // The block at the top of the page is one of the point's own.
  const here = usePanel((state) => {
    const at = state.activeBlock
    const range = state.compact.get(start)?.parts[part]?.[index]?.range
    return live && range !== undefined && at !== null && at >= range.start && at <= range.end
  })
  const { collapse, explore, scrollTo } = useActions()
  const { focus, props } = useTreeItem(path)
  const text = useMemo(() => withInlineCode(point?.text ?? "", arriving), [point?.text, arriving])
  if (point === undefined) {
    return null
  }
  const { end } = point.range
  const range = rangeLabel(point.range.start, end)
  const handleOpenChange = (): void => (open ? collapse(path) : explore(path))
  const handleClick = (): void => scrollTo(point.range.start, end)

  return (
    <Collapsible
      onOpenChange={handleOpenChange}
      open={open}
      render={
        <li
          className={GUIDE}
          data-osz-end={live ? end : undefined}
          data-osz-path={live ? path : undefined}
          data-osz-row={live ? "compact" : undefined}
          data-osz-start={live ? point.range.start : undefined}
          role="none"
        />
      }
    >
      <div className={`${LINE} ${COPY_LINE}`}>
        <Dot
          action={open ? "collapse" : "explore"}
          focus={focus}
          here={here}
          label={open ? "Collapse" : "Expand"}
          open={open}
          variant="search"
        />
        {/* The range is drawn from the attribute, so the bullet's text is the point alone. */}
        <button
          {...props}
          aria-expanded={props === null ? undefined : open}
          className={`${FOCUS_STOP} ${META} min-w-0 flex-1 text-left text-pretty`}
          data-osz-part="text"
          data-meta={range}
          onClick={handleClick}
          type="button"
        >
          <CopySpace />
          {text}
        </button>
        <CopyButton id={path} />
      </div>
      <CollapsibleContent className={FOLD}>
        <ExploreBullets live={live && open} path={path} />
      </CollapsibleContent>
    </Collapsible>
  )
}

// Memoized and subscribed to its own point, so words arriving for one point leave the others alone.
const Point = memo(PointView)

/**
 * A section's points: its child bullets, each a link to the blocks it is drawn from.
 *
 * A section that is folding closed is still drawn until it has closed, but its points are no
 * longer on show. So they keep their look and lose the attributes that say what they are:
 * anything reading the panel sees a section's points exactly while that section is open. `live`
 * says it is.
 */
export const Points = ({
  live = true,
  start,
}: {
  readonly start: number
  readonly live?: boolean
}) => {
  const status = usePanel((state) => state.compact.get(start)?.status ?? "idle")
  const error = usePanel((state) => state.compact.get(start)?.error ?? null)
  // How many points each part has: the list renders when a point is added, not when one grows.
  const counts = usePanel(
    useShallow((state) => state.compact.get(start)?.parts.map((points) => points.length) ?? [])
  )
  const { retryCompact } = useActions()
  const writing = status === "streaming"
  const waiting = writing && counts.every((count) => count === 0)

  return (
    <ul
      className={GROUP}
      data-osz-compact-status={live ? status : undefined}
      data-osz-parent={live ? start : undefined}
      role="none"
    >
      {/* Several points may be drawn from the same blocks, so a point is known by its place:
          parts are in page order, and a part's points keep the order they were written in. */}
      {counts.flatMap((count, part) =>
        Array.from({ length: count }, (_, index) => (
          <Point
            arriving={writing && index === count - 1}
            index={index}
            key={`${part}:${index}`}
            live={live}
            part={part}
            start={start}
          />
        ))
      )}
      {/* Until the first words come, one quiet line holds the place they will take. */}
      {waiting ? <SkeletonRow widths={["w-4/5", "w-3/5"]} /> : null}
      {status === "error" && error !== null ? (
        <li className="py-1 pr-2 pl-7.5" role="none">
          <ErrorNotice
            error={error}
            retry={() => retryCompact(start)}
            retryAction="retry-compact"
          />
        </li>
      ) : null}
    </ul>
  )
}
