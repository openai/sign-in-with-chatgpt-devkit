import type { ExtractResponse } from "../messages"
import { awaitExtraction, requestExtraction } from "../messages"

/** What reading a tab came to. */
export type PageRead =
  | { readonly readable: true; readonly extraction: ExtractResponse }
  | { readonly readable: false }

/**
 * Reads a tab's main content. A page extensions may not script (a browser page, the Web Store, a
 * local file, any scheme the extension has no host permission for) is reported as unreadable.
 */
export const readPage = async (tabId: number): Promise<PageRead> => {
  try {
    return { extraction: await requestExtraction(tabId), readable: true }
  } catch {
    return { readable: false }
  }
}

/**
 * Reads a tab's main content once it is there, waiting up to `waitMs` inside the page. Null when
 * the wait did not end with an answer, which is what a page replaced by a new document does: the
 * new document is read when it loads.
 */
export const awaitPage = async (tabId: number, waitMs: number): Promise<ExtractResponse | null> => {
  try {
    return await awaitExtraction(tabId, waitMs)
  } catch {
    return null
  }
}

/**
 * Whether the tab is showing a PDF. The PDF viewer has a scriptable document with no text in it,
 * which would otherwise look like an empty page.
 */
export const showsPDF = async (tabId: number): Promise<boolean> => {
  try {
    const [frame] = await chrome.scripting.executeScript({
      func: () => document.contentType,
      target: { tabId },
    })
    return frame?.result === "application/pdf"
  } catch {
    return false
  }
}
