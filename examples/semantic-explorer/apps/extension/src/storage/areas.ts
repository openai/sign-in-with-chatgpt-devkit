import { stringArea } from "./string-area"

// By default content scripts can read chrome.storage.local. It holds the ChatGPT tokens, so it is
// closed to everything but extension pages and the service worker. Every context applies the
// restriction on load, whichever runs first, and nothing is read or written before it has taken
// effect.
const restricted = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })

/** `chrome.storage.local`, readable only by extension contexts: tokens, settings and the cache. */
export const localArea = stringArea(chrome.storage.local, restricted)

/**
 * `chrome.storage.session`: in memory, cleared when the browser closes, and never readable by
 * content scripts. Holds what the worker and the panel hand each other.
 */
export const sessionArea = stringArea(chrome.storage.session)
