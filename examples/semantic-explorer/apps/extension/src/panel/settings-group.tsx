import { ChevronsUpDownIcon } from "lucide-react"
import type { ComponentProps, ReactNode } from "react"

/**
 * A titled group of settings rows, in the manner of a native settings pane: a tracked uppercase
 * heading over a softly elevated container whose rows are split by inset hairlines.
 */
export const SettingsGroup = ({
  children,
  footer,
  title,
}: {
  readonly title: string
  readonly children: ReactNode
  /** Shown under the container, for what concerns the group as a whole. */
  readonly footer?: ReactNode
}) => (
  <section aria-label={title} className="grid grid-cols-1 gap-2">
    <h2 className="text-muted-foreground/85 px-3.5 text-[0.71875rem] font-medium tracking-[0.055em] uppercase">
      {title}
    </h2>
    {/* Concentric with the rows' controls: their radius plus the rows' vertical padding (0.5rem). */}
    <div className="bg-card rounded-[calc(var(--radius-lg)+0.5rem)] shadow-[0_0_0_1px_oklch(0_0_0/0.055),0_1px_2px_-0.5px_oklch(0_0_0/0.05),0_2px_6px_0_oklch(0_0_0/0.025)] dark:shadow-[0_0_0_1px_oklch(1_0_0/0.08),inset_0_1px_0_0_oklch(1_0_0/0.04)]">
      {children}
    </div>
    {footer}
  </section>
)

/**
 * One row: what it sets on the left, the control on the right. Rows wrap rather than squeeze, so
 * at a large type size in a narrow panel the control drops under its label.
 */
export const SettingsRow = ({
  children,
  label,
  labelFor,
}: {
  readonly label: ReactNode
  /** The id of the control the label names. */
  readonly labelFor?: string
  readonly children?: ReactNode
}) => (
  // An inset hairline between rows, starting where the text does.
  <div className="not-first:before:bg-border/70 relative flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2 not-first:before:absolute not-first:before:inset-x-3.5 not-first:before:top-0 not-first:before:h-px">
    <label
      className="text-foreground/95 min-w-min flex-1 basis-0 text-sm font-medium"
      htmlFor={labelFor}
    >
      {label}
    </label>
    {children}
  </div>
)

/**
 * A row's picker: a native `<select>`, so scripts and assistive technology get the real thing,
 * drawn as the row's trailing value with up-and-down chevrons and a soft hover pill rather than a
 * permanently bordered box inside the card. Sized to its longest option.
 */
export const RowSelect = (props: ComponentProps<"select">) => (
  <span className="group/select relative -mr-1.5 flex max-w-full min-w-0 items-center">
    <select
      className="text-muted-foreground hover:bg-muted/80 hover:text-foreground focus-visible:bg-muted/80 focus-visible:text-foreground focus-visible:ring-ring/50 dark:hover:bg-foreground/[0.07] dark:focus-visible:bg-foreground/[0.07] h-8 max-w-full min-w-0 cursor-pointer appearance-none truncate rounded-lg bg-transparent py-1 pr-7 pl-2.5 text-right text-sm transition-[color,background-color,box-shadow] duration-150 ease-out outline-none [text-align-last:right] focus-visible:ring-3 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent [&>option]:bg-[Canvas] [&>option]:text-[CanvasText]"
      {...props}
    />
    <ChevronsUpDownIcon
      aria-hidden="true"
      className="text-muted-foreground/75 group-hover/select:text-foreground/80 pointer-events-none absolute right-2 size-3.5 transition-colors duration-150 ease-out"
    />
  </span>
)
