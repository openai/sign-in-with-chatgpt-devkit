import { createContext, use } from "react"
import { useStore } from "zustand"

import type { PanelActions } from "./controller"
import type { PanelState, PanelStore } from "./store"

/** What every panel component can reach: the store to read and the actions to call. */
export type Panel = {
  readonly store: PanelStore
  readonly actions: PanelActions
}

/** Provided once, at the root. */
export const PanelContext = createContext<Panel | null>(null)

const usePanelContext = (): Panel => {
  const panel = use(PanelContext)
  if (panel === null) {
    throw new Error("PanelContext is not provided")
  }
  return panel
}

/**
 * Subscribes to one value of the panel's state. The component renders again only when the selected
 * value changes, so select the narrowest thing that will do.
 */
export const usePanel = <T,>(selector: (state: PanelState) => T): T =>
  useStore(usePanelContext().store, selector)

/** The store itself, for reading the current state outside a render (a tree's data loader). */
export const usePanelStore = (): PanelStore => usePanelContext().store

/** The panel's actions. The object is the same for the life of the panel. */
export const useActions = (): PanelActions => usePanelContext().actions
