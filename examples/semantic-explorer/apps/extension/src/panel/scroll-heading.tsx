import { useEffect, useState } from "react"
import type { RefObject } from "react"

type HeadingKind = "title" | "heading"

type Slot = {
  readonly id: number
  readonly kind: HeadingKind
  readonly text: string
}

// Matches the text column of each heading level inside `<header className="pl-2">`:
// page title sits after `w-6` + `gap-1.5` (`pl-7.5`), section heading sits one `GROUP` deeper (`pl-15`).
const INDENT: Record<HeadingKind, string> = {
  heading: "pl-15",
  title: "pl-7.5",
}

type HeadingState = {
  readonly current: Slot | null
  readonly direction: 1 | -1
  readonly exiting: Slot | null
  readonly index: number
  readonly seq: number
}

const EMPTY: HeadingState = {
  current: null,
  direction: 1,
  exiting: null,
  index: -1,
  seq: 0,
}

const HEADING_SELECTOR = '[data-osz-part="title"], [data-osz-part="heading"]'

const activeHeadingIn = (container: HTMLElement) => {
  const edge = container.querySelector(".bar")?.getBoundingClientRect().bottom ?? 0
  const headings = [...container.querySelectorAll<HTMLElement>(HEADING_SELECTOR)].filter(
    (element) =>
      element.closest('[data-slot="collapsible-content"][data-closed], [hidden]') === null &&
      element.getBoundingClientRect().height > 0
  )
  let index = -1
  for (const [position, heading] of headings.entries()) {
    const rect = heading.getBoundingClientRect()
    if (rect.top + rect.height / 2 > edge) {
      break
    }
    index = position
  }
  const element = index === -1 ? null : (headings[index] ?? null)
  const text = element?.textContent?.trim() ?? null
  const kind: HeadingKind = element?.dataset.oszPart === "heading" ? "heading" : "title"
  return { index, kind, text: text === "" ? null : text }
}

/**
 * Shows the top-most bolded heading (page title or section heading) that has scrolled past the
 * sticky bar, cross-sliding vertically in the direction of scroll with a spring transition.
 */
export const ScrollHeading = ({ content }: { readonly content: RefObject<HTMLElement | null> }) => {
  const [state, setState] = useState<HeadingState>(EMPTY)

  useEffect(() => {
    const container = content.current
    if (container === null) {
      return
    }
    const update = (): void => {
      const { index, kind, text } = activeHeadingIn(container)
      setState((previous) => {
        if (
          text === (previous.current?.text ?? null) &&
          kind === (previous.current?.kind ?? kind)
        ) {
          return index === previous.index ? previous : { ...previous, index }
        }
        const direction: 1 | -1 = index > previous.index ? 1 : -1
        const seq = previous.seq + 1
        return {
          current: text === null ? null : { id: seq, kind, text },
          direction,
          exiting: previous.current,
          index,
          seq,
        }
      })
    }

    update()
    const resize = new ResizeObserver(update)
    resize.observe(container)
    const mutations = new MutationObserver(update)
    mutations.observe(container, { attributes: true, childList: true, subtree: true })
    addEventListener("scroll", update, { passive: true })
    addEventListener("resize", update, { passive: true })

    return () => {
      resize.disconnect()
      mutations.disconnect()
      removeEventListener("scroll", update)
      removeEventListener("resize", update)
    }
  }, [content])

  const clearExiting = (id: number): void => {
    setState((previous) =>
      previous.exiting?.id === id ? { ...previous, exiting: null } : previous
    )
  }

  const inClass = state.direction > 0 ? "header-heading-in-up" : "header-heading-in-down"
  const outClass = state.direction > 0 ? "header-heading-out-up" : "header-heading-out-down"

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none grid min-w-0 flex-1 grid-cols-1 overflow-hidden py-1"
      data-osz-part="scroll-heading"
    >
      {state.exiting === null ? null : (
        <span
          className={`truncate text-sm font-medium [grid-area:1/1] ${INDENT[state.exiting.kind]} ${outClass}`}
          key={state.exiting.id}
          onAnimationEnd={() => clearExiting(state.exiting?.id ?? -1)}
        >
          {state.exiting.text}
        </span>
      )}
      {state.current === null ? null : (
        <span
          className={`truncate text-sm font-medium [grid-area:1/1] ${INDENT[state.current.kind]} ${inClass}`}
          key={state.current.id}
        >
          {state.current.text}
        </span>
      )}
    </div>
  )
}
