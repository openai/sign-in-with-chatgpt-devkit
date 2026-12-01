import { Settings2Icon } from "lucide-react"
import { useRef, useState } from "react"
import { useShallow } from "zustand/react/shallow"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Toggle } from "@/components/ui/toggle"

import { Notice, PageTitle, SignInStatusNotice } from "./notice"
import { OutlineList } from "./outline-list"
import { useActions, usePanel } from "./panel-context"
import { usePlaceKeeper } from "./place-keeper"
import { ScrollHeading } from "./scroll-heading"
import { SettingsScreen } from "./settings-screen"
import { panelStatus } from "./status"
import { StopSpinner } from "./tree-row"
import { useAppearance } from "./use-appearance"

type StatusSlot = {
  readonly id: number
  readonly label: string
}

// Shown in the header while reading a page or before outline rows / related pages start streaming;
// when a stop handler is provided, hovering the spinner reveals the stop button in place. Label
// changes cross-slide vertically using the same spring animations as `ScrollHeading`.
const HeaderStatus = ({
  action,
  label,
  onStop,
}: {
  readonly action?: string
  readonly label: string
  readonly onStop?: () => void
}) => {
  const [slot, setSlot] = useState<{
    readonly current: StatusSlot
    readonly exiting: StatusSlot | null
  }>(() => ({ current: { id: 0, label }, exiting: null }))

  if (slot.current.label !== label) {
    setSlot({
      current: { id: slot.current.id + 1, label },
      exiting: slot.current,
    })
  }

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {action !== undefined && onStop !== undefined ? (
        <StopSpinner action={action} onClick={onStop} />
      ) : (
        <span className="text-muted-foreground flex size-6 shrink-0 items-center justify-center">
          <Spinner aria-hidden="true" className="size-3.5" />
        </span>
      )}
      <div className="grid min-w-0 flex-1 grid-cols-1 overflow-hidden py-1">
        {slot.exiting === null ? null : (
          <span
            aria-hidden="true"
            className="header-heading-out-up text-muted-foreground truncate text-sm [grid-area:1/1]"
            key={slot.exiting.id}
            onAnimationEnd={() =>
              setSlot((previous) =>
                previous.exiting?.id === slot.exiting?.id
                  ? { ...previous, exiting: null }
                  : previous
              )
            }
          >
            {slot.exiting.label}
          </span>
        )}
        <output
          className="header-heading-in-up text-muted-foreground truncate text-sm [grid-area:1/1]"
          key={slot.current.id}
        >
          {slot.current.label}
        </output>
      </div>
    </div>
  )
}

// Inline view is hidden until it is ready to ship: its toggle is shown only when the panel is
// opened with `?inline=1`, which the inline browser tests do. Nothing else can switch the view on.
const INLINE_VIEW = new URLSearchParams(globalThis.location?.search ?? "").get("inline") === "1"

// Shows the outline inside the page, in the page's own type, or only here. The panel's tree stays
// either way; `inline-bridge` does the rest.
const InlineToggle = () => {
  const inline = usePanel((state) => state.view === "inline")
  const { setView } = useActions()
  const handlePressedChange = (pressed: boolean): void => setView(pressed ? "inline" : "sidebar")

  return (
    <Toggle
      data-osz-action={inline ? "inline-off" : "inline-on"}
      onPressedChange={handlePressedChange}
      pressed={inline}
      size="lg"
      variant="outline"
    >
      Inline
    </Toggle>
  )
}

/**
 * The panel. Its root element carries the status and the facts tests and the benchmark read:
 * which tab, which extraction, whether the cache was hit, and the most requests in flight.
 */
export const App = () => {
  const { error, status } = usePanel(useShallow(panelStatus))
  const tabId = usePanel((state) => state.tabId)
  const fingerprint = usePanel((state) =>
    state.page.state === "extracted" ? state.page.fingerprint : undefined
  )
  const cache = usePanel((state) => state.cache)
  const maxInFlight = usePanel((state) => state.maxInFlight)
  const settingsOpen = usePanel((state) => state.settingsOpen)
  const hasRows = usePanel((state) => state.outline.keys.length > 0)
  // With other pages beside this one, the tree stays, and what the panel has to say about this
  // page (an error, no text) goes under its node.
  const hasTrail = usePanel((state) => state.trail.length > 1)
  // A page that can be read is a node of the tree from the start, closed until it is outlined.
  const readable = usePanel((state) => state.page.state === "extracted")
  const signedIn = usePanel((state) => state.account.state === "signed-in")
  const extracted = usePanel((state) => state.page.state === "extracted")
  const exploringRelated = usePanel((state) => state.related.status === "searching")
  const { stop, stopRelated, toggleSettings } = useActions()
  const content = useRef<HTMLElement>(null)
  usePlaceKeeper(content)
  useAppearance()
  // Loading/stop is only shown while extracting or before outline rows or related pages stream in.
  const loadingOutline = status === "outlining" && !hasRows
  let headerLead = <ScrollHeading content={content} />
  if (status === "extracting") {
    headerLead = <HeaderStatus label="Reading the page…" />
  } else if (loadingOutline) {
    headerLead = <HeaderStatus action="stop" label="Finding sections" onStop={stop} />
  } else if (exploringRelated) {
    headerLead = <HeaderStatus action="stop-related" label="Exploring…" onStop={stopRelated} />
  }

  return (
    <main
      data-osz-cache={cache ?? undefined}
      data-osz-error-kind={error?.kind}
      data-osz-fingerprint={fingerprint}
      data-osz-max-in-flight={maxInFlight}
      data-osz-status={status}
      data-osz-tab-id={tabId ?? undefined}
      className="flex min-h-screen flex-col gap-4 pb-8"
      ref={content}
    >
      {/* The settings cover the outline without touching it: while they are shown, the outline
          keeps its place, its open nodes and its focus, and is inert. */}
      <div className="contents" inert={signedIn && settingsOpen}>
        {/* The sticky header sits above row copy buttons (`z-20` vs `z-1`) and below the settings
            screen (`z-30`). Before rows or related pages stream it shows the loading status;
            otherwise it shows the top-most bolded heading that has scrolled past the bar. */}
        {signedIn ? (
          <div className="bar bg-background/85 sticky top-0 z-20 border-b backdrop-blur-md">
            {/* Left padding matches `<ol>`'s `px-2` so the header spinner aligns with the root dots. */}
            <header className="flex min-h-12 items-center gap-2 py-1 pr-3 pl-2">
              {headerLead}
              <span className="ml-auto flex shrink-0 items-center gap-1">
                {INLINE_VIEW && extracted ? <InlineToggle /> : null}
                <Button
                  aria-controls="settings"
                  aria-expanded={settingsOpen}
                  aria-label="Settings"
                  data-osz-action="settings"
                  onClick={toggleSettings}
                  size="icon-lg"
                  variant="ghost"
                >
                  <Settings2Icon />
                </Button>
              </span>
            </header>
          </div>
        ) : null}
        {/* With an outline, the page's title is the tree's top node and anything the panel has to
            say about the run sits under it, above the sections. */}
        {signedIn && (hasRows || hasTrail || readable) ? (
          <OutlineList notice={<Notice error={error} status={status} />} />
        ) : (
          <>
            {signedIn ? <PageTitle /> : null}
            <Notice error={error} status={status} />
          </>
        )}
        <SignInStatusNotice />
      </div>
      {signedIn ? <SettingsScreen /> : null}
    </main>
  )
}
