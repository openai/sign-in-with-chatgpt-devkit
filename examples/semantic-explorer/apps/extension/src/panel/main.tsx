import { createRoot } from "react-dom/client"

import { App } from "./app"
import { startPanel } from "./controller"
import { mountInlineBridge } from "./inline-bridge"
import { PanelContext } from "./panel-context"

import "./panel.css"
import { createPanelStore } from "./store"
import { parseSwitches } from "./switches"

// A change of colour scheme recolours nearly everything at once, and every colour transition would
// run with it, so the switch would smear. Transitions are held off for that one frame.
const snapOnSchemeChange = (): void => {
  const style = document.createElement("style")
  style.textContent = "*,*::before,*::after{transition:none !important}"
  document.head.append(style)
  // Reading layout applies the new colours while the override is still there.
  document.body.getBoundingClientRect()
  requestAnimationFrame(() => requestAnimationFrame(() => style.remove()))
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", snapOnSchemeChange)

const store = createPanelStore()
// Started before React renders: reading the page and the stored state does not wait for a paint.
const actions = startPanel(store, parseSwitches(location.search))
// Shows the outline inside the page while the reader has inline view on.
mountInlineBridge(store, actions)
const root = document.querySelector("#root")

if (root !== null) {
  createRoot(root).render(
    <PanelContext value={{ actions, store }}>
      <App />
    </PanelContext>
  )
}
