import { XIcon } from "lucide-react"
import { useEffect, useRef } from "react"

import { Button } from "@/components/ui/button"

import { ModelSettings } from "./model-settings"
import { useActions, usePanel } from "./panel-context"
import { SettingsGroup } from "./settings-group"
import { TypeSettings } from "./type-settings"
import { UsageSettings } from "./usage-settings"

/** Who is signed in, with the control to sign out. */
const Account = () => {
  const account = usePanel((state) => state.account)
  const { signOut } = useActions()
  if (account.state !== "signed-in") {
    return null
  }

  return (
    <SettingsGroup title="Account">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 basis-32 items-center gap-3">
          <span
            aria-hidden="true"
            className="from-foreground/[0.09] to-foreground/[0.04] text-foreground/80 dark:from-foreground/[0.15] dark:to-foreground/[0.06] flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-b text-xs font-semibold uppercase shadow-[inset_0_0_0_1px_oklch(0_0_0/0.07)] dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.1)]"
          >
            {account.label.charAt(0)}
          </span>
          <span className="min-w-0 truncate text-sm font-medium" data-osz-part="account">
            {account.label}
          </span>
        </div>
        <Button
          // Quiet destructive action flush with the row's trailing edge.
          className="text-destructive/85 hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/15 -mr-1.5 h-8 px-2.5 text-[0.8125rem] font-medium"
          data-osz-action="sign-out"
          onClick={signOut}
          variant="ghost"
        >
          Sign out
        </Button>
      </div>
    </SettingsGroup>
  )
}

/**
 * The settings, as a screen of their own over the outline. Its top bar takes the place of the
 * panel's: Back and the title. Escape goes back too.
 *
 * Closed, it is transparent and lets clicks through, but stays in the document and laid out, so
 * scripts can still choose a model through the pickers without opening anything (a closed
 * `hidden` or `inert` screen would refuse them). It is hidden from assistive technology then, and
 * focus moving into it opens it, so focus is never on a control that cannot be seen.
 */
export const SettingsScreen = () => {
  const open = usePanel((state) => state.settingsOpen)
  const { toggleSettings } = useActions()
  const screen = useRef<HTMLElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(open)

  useEffect(() => {
    const region = screen.current
    if (region === null) {
      return
    }
    if (open) {
      const goBack = (event: KeyboardEvent): void => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault()
          toggleSettings()
        }
      }
      document.addEventListener("keydown", goBack)
      return () => document.removeEventListener("keydown", goBack)
    }
    region.addEventListener("focusin", toggleSettings)
    return () => region.removeEventListener("focusin", toggleSettings)
  }, [open, toggleSettings])

  // Opening puts focus on Back; going back returns it to the control that opened the screen,
  // which is focusable again once the outline under the screen is no longer inert.
  useEffect(() => {
    if (open === wasOpen.current) {
      return
    }
    wasOpen.current = open
    if (open) {
      if (!screen.current?.contains(document.activeElement)) {
        back.current?.focus({ preventScroll: true })
      }
    } else {
      // Without `preventScroll`, focusing a control in the sticky bar scrolls the panel clear of
      // its scroll padding, which is all the way to the top.
      document
        .querySelector<HTMLElement>('[data-osz-action="settings"]')
        ?.focus({ preventScroll: true })
    }
  }, [open])

  return (
    <section
      aria-hidden={!open}
      aria-labelledby="settings-title"
      className="dark:bg-background fixed inset-0 z-30 overflow-y-auto overscroll-contain bg-[oklch(0.965_0_0)] opacity-0 transition-[opacity,translate] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] not-data-[open=true]:pointer-events-none not-data-[open=true]:-translate-y-2 data-[open=true]:opacity-100 data-[open=true]:duration-200 motion-reduce:translate-y-0 motion-reduce:transition-none"
      data-open={open}
      id="settings"
      ref={screen}
    >
      <header className="border-border/70 dark:bg-background/85 sticky top-0 z-10 flex min-h-12 items-center justify-between gap-2 border-b bg-[oklch(0.965_0_0/0.85)] py-1 pr-3 pl-4 backdrop-blur-md">
        <h1 className="text-[0.9375rem] font-semibold tracking-[-0.015em]" id="settings-title">
          Settings
        </h1>
        <Button
          aria-label="Close settings"
          className="hover:bg-foreground/[0.06] dark:hover:bg-muted/60"
          data-osz-action="settings-close"
          onClick={toggleSettings}
          ref={back}
          size="icon-lg"
          variant="ghost"
        >
          <XIcon className="size-4.5" />
        </Button>
      </header>
      <div className="mx-auto grid max-w-xl grid-cols-1 gap-6 px-4 pt-5 pb-10">
        <Account />
        <UsageSettings />
        <ModelSettings />
        <TypeSettings />
      </div>
    </section>
  )
}
