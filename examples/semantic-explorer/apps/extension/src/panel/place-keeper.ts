import { useEffect } from "react"
import type { RefObject } from "react"

/**
 * Keeps the reader's place in the tree while the panel changes height around it: sections above
 * opening and closing, their points arriving seconds after they were asked for, gists being
 * written, a notice coming or going.
 *
 * The browser's own scroll anchoring cannot be relied on for this. It gives up after a run of
 * adjustments with no scroll from the reader in between, which a half-second fold uses up, so
 * whatever arrives after a fold has opened would push the reader down the page. So the panel
 * turns it off and does the same thing itself: it remembers the section at the top of the view
 * and how far that section is from the bar, and puts it back there whenever the content changes
 * size. That is measured as the browser lays the change out, before it is painted, so nothing is
 * seen to move. A scroll by the reader makes the place it lands on the new one.
 */
export const usePlaceKeeper = (content: RefObject<HTMLElement | null>): void => {
  useEffect(() => {
    const element = content.current
    if (element === null) {
      return
    }
    // The section at the top of the view, how far below the bar it is meant to be, and where the
    // panel was scrolled to when that was last true.
    let anchor: Element | null = null
    let offset = 0
    let scrolledTo = scrollY
    // The lower edge of what stays at the top of the panel, which is where reading starts.
    const edge = (): number => element.querySelector(".bar")?.getBoundingClientRect().bottom ?? 0
    const below = (section: Element): number => section.getBoundingClientRect().top - edge()

    // A scroll moves the place by as much as it moved the panel, which is known without
    // measuring anything. That matters: a scroll is heard before the browser has laid out the
    // frame it is heard in, so by then a fold that is opening has already grown a little, and
    // a place read off the layout would take that growth for the reader's own doing. So the
    // growth not yet made up for is measured on the section already held, and a section newly
    // at the top of the view is given its place less that growth.
    const follow = (): void => {
      offset -= scrollY - scrolledTo
      scrolledTo = scrollY
      const owed = anchor?.isConnected === true ? below(anchor) - offset : 0
      for (const section of element.querySelector(".tree")?.children ?? []) {
        const { height } = section.getBoundingClientRect()
        const meant = below(section) - owed
        if (meant + height > 0) {
          anchor = section
          offset = meant
          return
        }
      }
      anchor = null
    }

    const observer = new ResizeObserver(() => {
      if (anchor?.isConnected !== true) {
        follow()
        return
      }
      // A section the reader was deep inside that has closed to less than was above the bar would
      // be out of sight altogether, so it is brought back to the bar.
      if (offset + anchor.getBoundingClientRect().height <= 0) {
        offset = 0
      }
      const drift = below(anchor) - offset
      if (Math.abs(drift) >= 1) {
        scrollBy({ behavior: "instant", top: drift })
        // The panel's own scroll is not a move to follow.
        scrolledTo = scrollY
      }
    })

    follow()
    observer.observe(element)
    addEventListener("scroll", follow, { passive: true })

    return () => {
      observer.disconnect()
      removeEventListener("scroll", follow)
    }
  }, [content])
}
