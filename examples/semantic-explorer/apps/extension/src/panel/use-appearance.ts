import { useEffect, useLayoutEffect } from "react"

import { fontFamilyOf, fontSizeOf, themeOf } from "../settings/appearance"
import { usePanel } from "./panel-context"

const DARK_MEDIA = "(prefers-color-scheme: dark)"

// Suppresses CSS transitions for one frame so a theme flip snaps instead of smearing.
const applyTheme = (resolved: "light" | "dark"): void => {
  const root = document.documentElement
  if (root.dataset.theme === resolved) {
    return
  }
  const previous = root.dataset.theme
  if (previous !== undefined) {
    const style = document.createElement("style")
    style.textContent = "*,*::before,*::after{transition:none !important}"
    document.head.append(style)
    root.dataset.theme = resolved
    void document.body.offsetHeight
    requestAnimationFrame(() => style.remove())
    return
  }
  root.dataset.theme = resolved
}

/**
 * Applies the reader's typeface, size, and theme to the whole panel as they change.
 */
export const useAppearance = (): void => {
  const family = usePanel((state) => fontFamilyOf(state.saved.fontFamily))
  const size = usePanel((state) => fontSizeOf(state.saved.fontSize))
  const theme = usePanel((state) => themeOf(state.saved.theme))

  useLayoutEffect(() => {
    const { style } = document.documentElement
    style.setProperty("font-size", `${size}px`)
    style.removeProperty("font-family")
    if (family !== null) {
      style.setProperty("font-family", family)
    }
  }, [family, size])

  useEffect(() => {
    if (theme !== "system") {
      applyTheme(theme)
      return
    }
    const media = matchMedia(DARK_MEDIA)
    const sync = (): void => applyTheme(media.matches ? "dark" : "light")
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [theme])
}
