import { spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { permitsModelCalls } from "@semantic-explorer/chatgpt/credential-store"
import type { Identity } from "@semantic-explorer/chatgpt/credential-store"
import type { Clock, Fetch } from "@semantic-explorer/chatgpt/platform"
import { beginSignIn, completeSignIn, parseCallback } from "@semantic-explorer/chatgpt/sign-in"
import type { PendingSignIn } from "@semantic-explorer/chatgpt/sign-in"

import {
  CredentialFileFormatError,
  credentialFilePath,
  openCredentialFile,
} from "./credential-file.ts"
import type { CredentialFile } from "./credential-file.ts"
import { startLoopbackServer } from "./loopback-server.ts"

const APP_NAME = "Semantic Explorer"
const DEFAULT_PORT = 1455
const DEFAULT_TIMEOUT_MS = 5 * 60_000
const CALLBACK_PATH = "/auth/callback"
const STOP_GRACE_MS = 250
// Completing a sign-in can chain four requests to the issuer (its configuration, the exchange,
// its keys, a revocation), each allowed 30 seconds, while the browser waits for its page. The
// listener's default would cut that connection after ten seconds of silence.
const IDLE_TIMEOUT_SECONDS = 180
const PORT_HELP = "The port must be 0 (any free port) or between 1024 and 65535."

const USAGE = `Usage: npm run sign-in -- [status | sign-out] [--port <number>]

  (no command)  Sign in with ChatGPT in your browser and save the session.
  status        Show who is signed in and when the access token expires.
  sign-out      Revoke the session and remove it from this machine.
  --port        Loopback port for the sign-in redirect: 1024 to 65535, or 0 for any free one
                (default ${DEFAULT_PORT}).`

/** What the command runs on. `sign-in.ts` wires the real ones in; tests pass their own. */
export type CommandDeps = {
  readonly fetch: Fetch
  /** Must return epoch milliseconds. */
  readonly now: Clock
  /** The credential file to read and write. */
  readonly path: string
  /** Opens a URL in the user's browser. Resolves false when no browser could be launched. */
  readonly openBrowser: (url: string) => Promise<boolean>
  /** Writes one line of output for the user. It is never given a token, a code or a verifier. */
  readonly print: (line: string) => void
  /** How long to wait for the browser to come back before giving up. */
  readonly timeoutMs: number
}

const displayName = (identity: Identity): string => identity.email ?? identity.name ?? identity.sub

const plainPage = (text: string, status: number): Response =>
  new Response(`${text}\n`, {
    headers: {
      "cache-control": "no-store",
      // The listener serves one page; nothing is gained by the browser keeping the connection.
      connection: "close",
      "content-type": "text/plain; charset=utf-8",
    },
    status,
  })

// What the browser's one trip to the callback produced: null for success, or why it failed.
type Arrival = { readonly failure: string | null }

// The one sign-in attempt a run of the command makes.
type Attempt = {
  // Set once the authorization request exists; the callback is refused before that.
  pending: PendingSignIn | null
  // "accepted" once a callback that belongs to this attempt has arrived (there is only ever
  // one), "expired" once the timeout has passed without one.
  phase: "waiting" | "accepted" | "expired"
}

// Whether a callback belongs to this attempt at all. One that does not (anything on this machine
// can request the callback path with a made-up state) is refused without using the attempt up;
// one that does ends it, whether it carries a code or the issuer's error.
const belongsTo = (pending: PendingSignIn, query: string): string | null => {
  const callback = parseCallback(`${pending.redirectURI}${query}`, pending)
  const unrelated =
    !callback.ok &&
    callback.error.kind === "sign-in-failed" &&
    (callback.error.reason === "state-mismatch" || callback.error.reason === "callback-mismatch")
  return unrelated ? callback.error.message : null
}

// Completes the sign-in for the callback's query string and saves it.
const completeAndSave = async (
  deps: CommandDeps,
  file: CredentialFile,
  pending: PendingSignIn,
  query: string
): Promise<Arrival> => {
  const completed = await completeSignIn(
    { fetch: deps.fetch, now: deps.now, store: file.store },
    // Built from the URI that was sent, not from the request, whose Host is the client's claim.
    { callbackURL: `${pending.redirectURI}${query}`, pending }
  )
  if (!completed.ok) {
    return { failure: completed.error.message }
  }
  const { credentials, switchedFrom } = completed.value
  await file.session.signIn(credentials)
  const previously = switchedFrom === null ? "" : ` (previously ${displayName(switchedFrom)})`
  deps.print(`Signed in as ${displayName(credentials.identity)}${previously}.`)
  deps.print(
    permitsModelCalls(credentials.scopes)
      ? "Model calls are permitted."
      : "Model calls are not permitted: ChatGPT plan usage was not allowed during sign-in."
  )
  return { failure: null }
}

// As above, with a failure to save (the credential file cannot be written, say) reported like
// any other failure instead of escaping from the request handler.
const finishSignIn = async (
  deps: CommandDeps,
  file: CredentialFile,
  pending: PendingSignIn,
  query: string
): Promise<Arrival> => {
  try {
    return await completeAndSave(deps, file, pending, query)
  } catch {
    return { failure: "The sign-in could not be saved." }
  }
}

const signIn = async (deps: CommandDeps, port: number): Promise<number> => {
  const file = openCredentialFile(deps)
  const arrival = Promise.withResolvers<Arrival>()
  const attempt: Attempt = { pending: null, phase: "waiting" }
  let timer: ReturnType<typeof setTimeout> | undefined

  let server: Awaited<ReturnType<typeof startLoopbackServer>>
  try {
    server = await startLoopbackServer({
      fetch: async (request) => {
        const url = new URL(request.url)
        const { pending } = attempt
        // The Host check keeps a web page from reaching the listener through a name it controls.
        if (
          request.method !== "GET" ||
          url.pathname !== CALLBACK_PATH ||
          request.headers.get("host") !== `127.0.0.1:${server.port}` ||
          pending === null
        ) {
          return plainPage("Not found.", 404)
        }
        if (attempt.phase !== "waiting") {
          return plainPage("This sign-in has already been used or has timed out.", 409)
        }
        const refusal = belongsTo(pending, url.search)
        if (refusal !== null) {
          return plainPage(refusal, 400)
        }
        // Accepted before anything is awaited, so a second request cannot also be accepted.
        attempt.phase = "accepted"
        clearTimeout(timer)
        const outcome = await finishSignIn(deps, file, pending, url.search)
        arrival.resolve(outcome)
        return outcome.failure === null
          ? plainPage("Sign-in finished. You can close this tab and return to the terminal.", 200)
          : plainPage(`Sign-in failed: ${outcome.failure}`, 400)
      },
      idleTimeout: IDLE_TIMEOUT_SECONDS,
      port,
    })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) {
      throw error
    }
    deps.print(
      `Port ${port} on 127.0.0.1 is already in use. Close what is using it or pass --port.`
    )
    return 1
  }

  try {
    const started = await beginSignIn(
      { fetch: deps.fetch, store: file.store },
      { appName: APP_NAME, port: server.port ?? port }
    )
    if (!started.ok) {
      deps.print(started.error.message)
      return 1
    }
    attempt.pending = started.value.pending
    timer = setTimeout(() => {
      if (attempt.phase === "waiting") {
        attempt.phase = "expired"
        arrival.resolve({ failure: "Timed out waiting for the sign-in to finish in the browser." })
      }
    }, deps.timeoutMs)
    deps.print("Opening your browser to sign in with ChatGPT…")
    // Raced against the sign-in itself, because some openers only return when the browser closes.
    const launched = await Promise.race([
      deps.openBrowser(started.value.url),
      arrival.promise.then(() => true),
    ])
    if (!launched) {
      // The URL holds no token or code, only the request's one-time values, and has to be whole
      // to be usable.
      deps.print("Could not open a browser. Open this URL to continue:")
      deps.print(started.value.url)
    }
    const { failure } = await arrival.promise
    if (failure !== null) {
      deps.print(failure)
    }
    return failure === null ? 0 : 1
  } finally {
    clearTimeout(timer)
    // A graceful stop lets the browser receive the page that answers its request, but it also
    // waits for the idle connections a browser keeps open, so it is given a moment and then forced.
    await Promise.race([server.stop(), sleep(STOP_GRACE_MS)])
    await server.stop(true)
  }
}

const status = async (deps: CommandDeps): Promise<number> => {
  // Reads the file only. Asking the session for a token could refresh, which needs the network.
  const credentials = await openCredentialFile(deps).store.readCredentials()
  if (credentials === null) {
    deps.print("Not signed in.")
    return 1
  }
  const remaining = credentials.expiresAt - deps.now()
  deps.print(`Signed in as ${displayName(credentials.identity)}.`)
  if (remaining <= 0) {
    deps.print(
      credentials.refreshToken === null
        ? "The access token has expired. Sign in again."
        : "The access token has expired and will be refreshed the next time it is used."
    )
  } else {
    const duration =
      remaining < 60_000 ? "less than a minute" : `${Math.ceil(remaining / 60_000)} minutes`
    deps.print(`The access token expires in ${duration}.`)
  }
  deps.print(
    permitsModelCalls(credentials.scopes)
      ? "Model calls are permitted."
      : "Model calls are not permitted."
  )
  return 0
}

const signOut = async (deps: CommandDeps): Promise<number> => {
  const file = openCredentialFile(deps)
  const wasSignedIn = (await file.store.readCredentials()) !== null
  const outcome = await file.session.signOut()
  if (!wasSignedIn) {
    deps.print("Not signed in.")
    return 0
  }
  deps.print("Signed out. The session was removed from this machine.")
  if (outcome.error !== null) {
    deps.print(
      `ChatGPT did not confirm that the session is revoked (${outcome.error.message}) You can disconnect the app in ChatGPT's settings.`
    )
  }
  return 0
}

// Ports below 1024 need privileges, and 80 could never work at all: a browser leaves the
// default port out of the address it is redirected to. 0 asks for any free port.
const parsePort = (text: string | undefined): number | null => {
  if (text === undefined) {
    return DEFAULT_PORT
  }
  if (!/^\d+$/u.test(text)) {
    return null
  }
  const port = Number(text)
  return Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65_535)) ? port : null
}

/**
 * Runs the sign-in command with the given arguments (without the program name) and resolves the
 * process exit code: 0 for success, 1 for a failure the user can read about in the output, 2 for
 * arguments it does not understand. With no command it signs in: it listens on the loopback port,
 * opens the browser, accepts one callback, saves the session and reports who signed in.
 */
export const runCommand = async (args: readonly string[], deps: CommandDeps): Promise<number> => {
  let parsed: ReturnType<typeof parseArguments>
  try {
    parsed = parseArguments(args)
  } catch {
    deps.print(USAGE)
    return 2
  }
  const [command, ...extra] = parsed.positionals
  const port = parsePort(parsed.values.port)
  if (extra.length > 0 || port === null) {
    deps.print(port === null ? PORT_HELP : USAGE)
    return 2
  }
  try {
    if (command === undefined) {
      return await signIn(deps, port)
    }
    if (command === "status") {
      return await status(deps)
    }
    if (command === "sign-out") {
      return await signOut(deps)
    }
  } catch (error) {
    deps.print(error instanceof CredentialFileFormatError ? error.message : "The command failed.")
    return 1
  }
  deps.print(USAGE)
  return 2
}

const parseArguments = (args: readonly string[]) =>
  parseArgs({
    allowPositionals: true,
    args: [...args],
    options: { port: { type: "string" } },
    strict: true,
  })

// How each platform opens a URL in the default browser. The URL is one argument of the command,
// never part of a shell line.
const BROWSER_COMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["darwin", ["open"]],
  ["linux", ["xdg-open"]],
  ["win32", ["rundll32", "url.dll,FileProtocolHandler"]],
])

/** Opens a URL in the default browser. Resolves false when no browser could be launched. */
export const openInBrowser = async (url: string): Promise<boolean> => {
  const command = BROWSER_COMMANDS.get(process.platform)
  if (command === undefined) {
    return false
  }
  try {
    const opener = spawn(command[0] ?? "", [...command.slice(1), url], { stdio: "ignore" })
    // An opener that stays in the foreground must not keep this command from exiting.
    opener.unref()
    const [code] = await once(opener, "exit")
    return code === 0
  } catch {
    return false
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), {
    fetch,
    now: Date.now,
    openBrowser: openInBrowser,
    path: credentialFilePath(process.env.OSZ_CREDENTIALS_FILE),
    print: (line) => {
      process.stdout.write(`${line}\n`)
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
  })
}
