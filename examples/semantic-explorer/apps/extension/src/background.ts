/**
 * The service worker. It is built as a single classic script and Chrome may stop it whenever it is
 * idle, so there is no top-level `await`, every event listener is registered synchronously at the
 * top level, and anything that must outlive one event is kept in `chrome.storage`.
 */
import {
  createWorkerSession,
  credentialStore,
  extensionFetch,
  webLock,
} from "./auth/extension-session"
import { CALLBACK_URL_FILTER, createSignInFlow } from "./auth/sign-in-flow"
import { signInStatusRecord } from "./auth/sign-in-status"
import { clickRecord } from "./background/click-record"
import { accessTokenForPanel, isWorkerCommand } from "./background/worker-protocol"
import type { WorkerCommand, WorkerReplyMap } from "./background/worker-protocol"
import { createPageCache } from "./cache/page-cache"
import { trailStorage } from "./panel/trail-storage"
import { clearModelList, modelListRecord } from "./settings/settings-storage"
import { clearUsage, usageRecord } from "./settings/usage-storage"
import { localArea, sessionArea } from "./storage/areas"

const session = createWorkerSession()
// Where the reader has been, per tab. It belongs to the account, so it goes when they sign out,
// and a tab's goes with the tab.
const trails = trailStorage(sessionArea, webLock)
const flow = createSignInFlow({
  area: sessionArea,
  clearAccountData: async () => {
    const cache = createPageCache(localArea, undefined, webLock)
    await Promise.all([
      cache.clear(async () => Object.keys(await chrome.storage.local.get(null))),
      clearModelList(modelListRecord(localArea), webLock),
      clearUsage(usageRecord(localArea), webLock),
      trails.clear(),
    ])
  },
  fetch: extensionFetch,
  lock: webLock,
  readStatus: signInStatusRecord.read,
  session,
  store: credentialStore,
  tabs: chrome.tabs,
  writeStatus: signInStatusRecord.write,
})

// Browser event listeners have no reply channel. Their optional work can outlive the tab.
const detach = (task: Promise<void>): void => {
  void task.catch(() => null)
}

const openPanel = async (windowId: number): Promise<void> => {
  try {
    await chrome.sidePanel.open({ windowId })
  } catch {
    // No user gesture (a click dispatched by a test) or no such window. The click is still
    // recorded, and a panel that is open some other way acts on it.
  }
}

chrome.action.onClicked.addListener((tab) => {
  const at = Date.now()
  // sidePanel.open only works while the click's user gesture is live, so it is called before
  // anything is awaited.
  void openPanel(tab.windowId)
  if (tab.id !== undefined) {
    // The panel takes a fresh record as the request to outline that tab, and measures from it.
    detach(clickRecord(tab.windowId, sessionArea).write({ at, tabId: tab.id }))
  }
})

chrome.windows.onRemoved.addListener((windowId) => {
  detach(clickRecord(windowId, sessionArea).remove())
})

chrome.runtime.onInstalled.addListener(() => {
  // With this on, Chrome opens the panel itself and never reports the click, and the setting
  // outlives the version that made it.
  detach(chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }))
})

// The sign-in ends with the auth tab being sent to a loopback URL nothing listens on. Which event
// reports that navigation depends on how it was made: a redirect by script starts a navigation of
// its own, a redirect by the server only shows up when the request it leads to fails, and if some
// local server does answer on the port the navigation simply commits. All three are watched,
// through a URL filter so the worker is started for nothing else, and the flow acts on the first.
const finishSignIn = (details: {
  readonly frameId: number
  readonly tabId: number
  readonly url: string
}): void => {
  if (details.frameId === 0) {
    detach(flow.finish(details.tabId, details.url))
  }
}
const callbackOnly = { url: [CALLBACK_URL_FILTER] }
chrome.webNavigation.onBeforeNavigate.addListener(finishSignIn, callbackOnly)
chrome.webNavigation.onErrorOccurred.addListener(finishSignIn, callbackOnly)
chrome.webNavigation.onCommitted.addListener(finishSignIn, callbackOnly)

chrome.tabs.onRemoved.addListener((tabId) => {
  detach(flow.cancel(tabId))
  detach(trails.forget(tabId))
})

type AnyReply = WorkerReplyMap[keyof WorkerReplyMap]

const perform = async (command: WorkerCommand): Promise<AnyReply> => {
  switch (command.type) {
    case "worker/access-token": {
      return await accessTokenForPanel(session)
    }
    case "worker/sign-in": {
      return { started: await flow.start(command.reconsent) }
    }
    case "worker/sign-out": {
      await flow.signOut()
      return { signedOut: true }
    }
    default: {
      return command satisfies never
    }
  }
}

// A command that fails here (a tab that would not open, storage that would not write) is answered
// with null rather than left hanging, and the sender carries on without the worker's help.
const answer = async (command: WorkerCommand): Promise<AnyReply> => {
  try {
    return await perform(command)
  } catch {
    return null
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Content script events and messages meant for other listeners share this channel. Only this
  // extension's own pages may command the worker (a content script's sender URL is its page's);
  // everything else is left unanswered.
  if (!isWorkerCommand(message, sender, chrome.runtime)) {
    return false
  }
  // Returning true keeps the channel open for the asynchronous reply.
  detach(answer(message).then(sendResponse))
  return true
})

detach(flow.recover())
