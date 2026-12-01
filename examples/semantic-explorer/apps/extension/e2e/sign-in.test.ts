import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { get } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

import type { Credentials } from "@semantic-explorer/chatgpt/credential-store"
import {
  createFakeService,
  createSigningKey,
  errorOf,
  FAKE_ENDPOINTS,
  jsonResponse,
  valueOf,
} from "@semantic-explorer/chatgpt/testing"
import type { RecordedRequest } from "@semantic-explorer/chatgpt/testing"
import { afterAll, describe, expect, test } from "vitest"

import { createFileStorageArea, currentCredentials, openCredentialFile } from "./credential-file.ts"
import { startLoopbackServer } from "./loopback-server.ts"
import { runCommand } from "./sign-in.ts"

const NOW_MS = 1_800_000_000_000
const ALL_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
const ZOE = { email: "zoe@example.com", name: "Zoë Example", sub: "user-1" }

const key = await createSigningKey("key-1")

const directories: string[] = []
afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { force: true, recursive: true })))
})

// A credential file path in a directory of its own that does not exist yet.
const temporaryFilePath = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), "osz-sign-in-"))
  directories.push(directory)
  return path.join(directory, "config", "store.json")
}

type Page = { readonly status: number; readonly text: string }

// Plays the user's browser: it is handed the authorization URL, "signs in", and follows the
// redirect to the loopback listener with a real HTTP request.
const createBrowser = (
  redirect: (authorization: URLSearchParams) => readonly (readonly [string, string])[]
) => {
  const opened: URL[] = []
  const page = Promise.withResolvers<Page>()
  const follow = async (authorization: URL) => {
    const query = new URLSearchParams(redirect(authorization.searchParams).map(([k, v]) => [k, v]))
    const response = await fetch(`${authorization.searchParams.get("redirect_uri")}?${query}`)
    page.resolve({ status: response.status, text: await response.text() })
  }
  return {
    open: (url: string) => {
      const authorization = new URL(url)
      opened.push(authorization)
      void follow(authorization)
      return Promise.resolve(true)
    },
    opened,
    page: page.promise,
  }
}

const approving = (authorization: URLSearchParams) =>
  [
    ["code", "code-1"],
    ["scope", ALL_SCOPES],
    ["state", authorization.get("state") ?? ""],
    ["iss", "https://auth.openai.com"],
    ["client_id", "oaiapp_new"],
  ] as const

// The issuer and API the command talks to. The ID token it issues carries the nonce of the
// authorization request the browser was last sent to.
const createService = (
  browser: { readonly opened: readonly URL[] },
  token: (request: RecordedRequest) => Response | Promise<Response> = async () =>
    jsonResponse({
      access_token: "access-1",
      expires_in: 3600,
      id_token: await key.sign({
        aud: "oaiapp_new",
        email: ZOE.email,
        exp: NOW_MS / 1000 + 3600,
        iat: NOW_MS / 1000,
        iss: "https://auth.openai.com",
        name: ZOE.name,
        nonce: browser.opened.at(-1)?.searchParams.get("nonce") ?? "",
        sub: ZOE.sub,
      }),
      refresh_token: "refresh-1",
      scope: ALL_SCOPES,
      token_type: "Bearer",
    })
) =>
  createFakeService(key, (request) => {
    if (request.url === FAKE_ENDPOINTS.token) {
      return token(request)
    }
    return request.url === FAKE_ENDPOINTS.revocation ? new Response(null) : jsonResponse({}, 404)
  })

const run = async (
  args: readonly string[],
  options: {
    readonly filePath: string
    readonly browser?: ReturnType<typeof createBrowser>
    readonly service?: ReturnType<typeof createService>
    readonly timeoutMs?: number
  }
) => {
  const browser = options.browser ?? createBrowser(approving)
  const service = options.service ?? createService(browser)
  const lines: string[] = []
  const code = await runCommand(args, {
    fetch: service.fetch,
    now: () => NOW_MS,
    openBrowser: browser.open,
    path: options.filePath,
    print: (line) => {
      lines.push(line)
    },
    timeoutMs: options.timeoutMs ?? 5000,
  })
  return { browser, code, output: lines.join("\n"), service }
}

const readFileJSON = async (filePath: string) => JSON.parse(await readFile(filePath, "utf-8"))

const SIGNED_IN: Credentials = {
  accessToken: "access-1",
  clientId: "oaiapp_new",
  earliestRefreshAt: null,
  expiresAt: NOW_MS + 3_600_000,
  identity: ZOE,
  refreshToken: "refresh-1",
  scopes: ALL_SCOPES.split(" "),
}

describe("sign-in", () => {
  test("signs in through the browser and saves the session to the credential file", async () => {
    const filePath = await temporaryFilePath()
    const { browser, code, output, service } = await run(["--port", "0"], { filePath })
    const [authorization] = browser.opened
    const exchange = service.requests.find((request) => request.url === FAKE_ENDPOINTS.token)
    const sent = new URLSearchParams(exchange?.body)

    expect(code).toBe(0)
    expect(await browser.page).toEqual({
      status: 200,
      text: "Sign-in finished. You can close this tab and return to the terminal.\n",
    })
    expect(authorization?.searchParams.get("agent_name_hint")).toBe("Semantic Explorer")
    expect(authorization?.searchParams.get("redirect_uri")).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/u
    )
    expect(sent.get("redirect_uri")).toBe(authorization?.searchParams.get("redirect_uri") ?? "")
    expect(output).toContain("Signed in as zoe@example.com.")
    expect(output).toContain("Model calls are permitted.")

    const file = await readFileJSON(filePath)
    expect(Object.keys(file).toSorted()).toEqual([
      "chatgpt.credentials",
      "chatgpt.hostId",
      "chatgpt.registration",
    ])
    expect(JSON.parse(file["chatgpt.credentials"])).toEqual(SIGNED_IN)
    expect(JSON.parse(file["chatgpt.registration"])).toEqual({
      clientId: "oaiapp_new",
      identity: ZOE,
    })
    expect(file["chatgpt.hostId"]).toBe(authorization?.searchParams.get("ext_agent_host_id"))
    expect(file["chatgpt.hostId"]).toMatch(/^urn:uuid:[\da-f-]{36}$/u)
  })

  test("keeps the file private and leaves no temporary files behind", async () => {
    const filePath = await temporaryFilePath()
    await run(["--port", "0"], { filePath })
    const file = await stat(filePath)
    const directory = await stat(path.dirname(filePath))

    expect(file.mode % 0o1000).toBe(0o600)
    expect(directory.mode % 0o1000).toBe(0o700)
    const entries = await readdir(path.dirname(filePath))
    const lock = await stat(`${filePath}.lock`)
    expect(entries.toSorted()).toEqual(["store.json", "store.json.lock"])
    expect(lock.mode % 0o1000).toBe(0o600)
  })

  test("never prints a token, the code, the verifier or the authorization URL", async () => {
    const filePath = await temporaryFilePath()
    const { browser, output, service } = await run(["--port", "0"], { filePath })
    const exchange = service.requests.find((request) => request.url === FAKE_ENDPOINTS.token)
    const secrets = [
      "access-1",
      "refresh-1",
      "code-1",
      new URLSearchParams(exchange?.body).get("code_verifier") ?? "",
      browser.opened[0]?.searchParams.get("state") ?? "",
      browser.opened[0]?.searchParams.get("nonce") ?? "",
      "https://auth.openai.com",
    ]

    expect(secrets.every((secret) => secret.length > 0)).toBe(true)
    expect(secrets.filter((secret) => output.includes(secret))).toEqual([])
  })

  test("prints the URL to open when no browser can be launched", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const lines: string[] = []
    const code = await runCommand(["--port", "0"], {
      fetch: createService(browser).fetch,
      now: () => NOW_MS,
      openBrowser: async (url) => {
        await browser.open(url)
        return false
      },
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 5000,
    })

    expect(code).toBe(0)
    expect(lines).toContain(browser.opened[0]?.href ?? "")
  })

  test("a request with a wrong state is refused without ending the sign-in", async () => {
    const filePath = await temporaryFilePath()
    const pages: Page[] = []
    const visited = Promise.withResolvers<null>()
    const browser = createBrowser(approving)
    // What any page in the user's browser can make it request, with no knowledge of the state,
    // followed by the genuine redirect.
    const visit = async (url: string) => {
      const authorization = new URL(url)
      const redirectWith = (state: string) => {
        const query = new URLSearchParams(
          approving(authorization.searchParams).map(([name, value]) => [name, value])
        )
        query.set("state", state)
        return `${authorization.searchParams.get("redirect_uri")}?${query}`
      }
      const forged = await fetch(redirectWith("guess"))
      pages.push({ status: forged.status, text: await forged.text() })
      const genuine = await fetch(redirectWith(authorization.searchParams.get("state") ?? ""))
      pages.push({ status: genuine.status, text: await genuine.text() })
      visited.resolve(null)
    }
    const lines: string[] = []
    const service = createService(browser)
    const code = await runCommand(["--port", "0"], {
      fetch: service.fetch,
      now: () => NOW_MS,
      openBrowser: async (url) => {
        // Only recorded, so the service can read the nonce; `visit` makes the requests.
        browser.opened.push(new URL(url))
        await visit(url)
        return true
      },
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 5000,
    })
    const { store } = openCredentialFile({
      fetch: service.fetch,
      now: () => NOW_MS,
      path: filePath,
    })

    await visited.promise
    expect(pages.map(({ status }) => status)).toEqual([400, 200])
    expect(code).toBe(0)
    expect(lines.join("\n")).toContain("Signed in as zoe@example.com.")
    expect(await store.readCredentials()).toMatchObject({ accessToken: "access-1" })
  })

  test("a wrong state alone saves nothing and the command gives up at the timeout", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser((authorization) => [
      ...approving(authorization).filter(([name]) => name !== "state"),
      ["state", "forged"],
    ])
    const { code, output, service } = await run(["--port", "0"], {
      browser,
      filePath,
      timeoutMs: 300,
    })
    const { store } = openCredentialFile({
      fetch: service.fetch,
      now: () => NOW_MS,
      path: filePath,
    })

    expect(code).toBe(1)
    expect(output).toContain("Timed out waiting for the sign-in to finish in the browser.")
    expect(await browser.page).toEqual({
      status: 400,
      text: "The sign-in response did not match this attempt. Try again.\n",
    })
    expect(await store.readCredentials()).toBeNull()
    expect(await store.readRegistration()).toBeNull()
    expect(service.requests.some((request) => request.url === FAKE_ENDPOINTS.token)).toBe(false)
  })

  test("reports a declined sign-in", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser((authorization) => [
      ["error", "access_denied"],
      ["state", authorization.get("state") ?? ""],
    ])
    const { code, output } = await run(["--port", "0"], { browser, filePath })

    expect(code).toBe(1)
    expect(output).toContain("Sign-in was cancelled before it finished.")
  })

  test("accepts one callback and ignores everything else sent to the listener", async () => {
    const filePath = await temporaryFilePath()
    const statuses: number[] = []
    const firstAnswer = Promise.withResolvers<null>()
    const visited = Promise.withResolvers<null>()
    // Before the real redirect, the "browser" makes requests a listener must not act on, then
    // follows the redirect twice at once.
    const browser = createBrowser(approving)
    const visit = async (url: string) => {
      const authorization = new URL(url)
      const callback = `${authorization.searchParams.get("redirect_uri")}?${new URLSearchParams(
        approving(authorization.searchParams).map(([name, value]) => [name, value])
      )}`
      const statusWithHost = async (host: string): Promise<number | undefined> => {
        const request = get(callback, { headers: { host } })
        const [response] = await once(request, "response")
        response.resume()
        return response.statusCode
      }
      const strays = await Promise.all([
        fetch(callback.replace("/auth/callback", "/favicon.ico")).then(
          (response) => response.status
        ),
        fetch(callback, { method: "POST" }).then((response) => response.status),
        statusWithHost("attacker.example"),
        statusWithHost(new URL(callback).host.replace("127.0.0.1", "localhost")),
      ])
      statuses.push(...strays.map((status) => status ?? 0))
      const twice = await Promise.all(
        [callback, callback].map(async (target) => {
          const response = await fetch(target)
          firstAnswer.resolve(null)
          return response.status
        })
      )
      statuses.push(...twice.toSorted())
      visited.resolve(null)
    }
    // The exchange waits until one of the two redirects has been answered, which can only be the
    // one that was refused.
    const service = createService(browser, async () => {
      await firstAnswer.promise
      return jsonResponse({ error: "invalid_grant" }, 400)
    })
    const lines: string[] = []
    const code = await runCommand(["--port", "0"], {
      fetch: service.fetch,
      now: () => NOW_MS,
      openBrowser: (url) => {
        void visit(url)
        return Promise.resolve(true)
      },
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 5000,
    })

    expect(code).toBe(1)
    expect(lines.join("\n")).toContain("The sign-in expired before it finished.")
    expect(service.requests.filter((request) => request.url === FAKE_ENDPOINTS.token)).toHaveLength(
      1
    )
    await visited.promise
    expect(statuses).toEqual([404, 404, 404, 404, 400, 409])
  })

  test("gives up after the timeout", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const lines: string[] = []
    const code = await runCommand(["--port", "0"], {
      fetch: createService(browser).fetch,
      now: () => NOW_MS,
      openBrowser: () => Promise.resolve(true),
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 30,
    })

    expect(code).toBe(1)
    expect(lines.at(-1)).toBe("Timed out waiting for the sign-in to finish in the browser.")
  })

  test("says so when the port is taken", async () => {
    const filePath = await temporaryFilePath()
    const occupant = await startLoopbackServer({
      fetch: () => new Response("busy"),
      port: 0,
    })
    const port = occupant.port ?? 0
    const { browser, code, output } = await run(["--port", String(port)], { filePath })
    await occupant.stop()

    expect(code).toBe(1)
    expect(output).toBe(
      `Port ${port} on 127.0.0.1 is already in use. Close what is using it or pass --port.`
    )
    expect(browser.opened).toHaveLength(0)
  })

  test("rejects arguments it does not understand", async () => {
    const filePath = await temporaryFilePath()
    const outcomes = await Promise.all(
      [["sign-up"], ["--verbose"], ["status", "now"], ["--port", "http"], ["--port", "70000"]].map(
        (args) => run(args, { filePath })
      )
    )

    expect(outcomes.map(({ code }) => code)).toEqual([2, 2, 2, 2, 2])
    expect(outcomes.map(({ output }) => output.split(" ").slice(0, 2).join(" "))).toEqual([
      "Usage: npm",
      "Usage: npm",
      "Usage: npm",
      "The port",
      "The port",
    ])
    expect(outcomes.every(({ browser }) => browser.opened.length === 0)).toBe(true)
  })
})

describe("status and sign-out", () => {
  test("status reports the identity and the token's lifetime without any request", async () => {
    const filePath = await temporaryFilePath()
    await run(["--port", "0"], { filePath })
    const { code, output, service } = await run(["status"], { filePath })

    expect(code).toBe(0)
    expect(output).toBe(
      [
        "Signed in as zoe@example.com.",
        "The access token expires in 60 minutes.",
        "Model calls are permitted.",
      ].join("\n")
    )
    expect(service.requests).toHaveLength(0)
  })

  test("status reports the final seconds and the expiry of an access-only grant", async () => {
    const active = await fileExpiringIn(0.25, undefined, { refreshToken: null })
    const expired = await fileExpiringIn(-1, undefined, { refreshToken: null })

    const activeStatus = await run(["status"], { filePath: active.filePath })
    const expiredStatus = await run(["status"], { filePath: expired.filePath })
    expect(activeStatus.output).toContain("expires in less than a minute")
    expect(expiredStatus.output).toContain("Sign in again")
  })

  test("status says when nobody is signed in", async () => {
    const { code, output } = await run(["status"], { filePath: await temporaryFilePath() })

    expect(code).toBe(1)
    expect(output).toBe("Not signed in.")
  })

  test("a second process reading the file sees the same session", async () => {
    const filePath = await temporaryFilePath()
    await run(["--port", "0"], { filePath })
    const { stdout: output } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", path.join(import.meta.dirname, "sign-in.ts"), "status"],
      { env: { ...process.env, OSZ_CREDENTIALS_FILE: filePath } }
    )

    expect(output).toContain("Signed in as zoe@example.com.")
    expect(output).toContain("Model calls are permitted.")
  })

  test("sign-out revokes the refresh token and clears the session", async () => {
    const filePath = await temporaryFilePath()
    await run(["--port", "0"], { filePath })
    const { code, output, service } = await run(["sign-out"], { filePath })
    const revocation = service.requests.find((request) => request.url === FAKE_ENDPOINTS.revocation)
    const after = await run(["status"], { filePath })
    const file = await readFileJSON(filePath)

    expect(code).toBe(0)
    expect(output).toBe("Signed out. The session was removed from this machine.")
    expect(new URLSearchParams(revocation?.body).get("token")).toBe("refresh-1")
    expect(after.output).toBe("Not signed in.")
    expect(Object.keys(file).toSorted()).toEqual(["chatgpt.hostId", "chatgpt.registration"])
  })

  test("refuses to touch a file that is not a credential file", async () => {
    const filePath = await temporaryFilePath()
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, "{ this is not json")
    const { code, output } = await run(["status"], { filePath })
    const signIn = await run(["--port", "0"], { filePath })

    expect(code).toBe(1)
    expect(output).toContain("is not a credential file")
    expect(signIn.code).toBe(1)
    expect(await readFile(filePath, "utf-8")).toBe("{ this is not json")
  })
})

const ROTATED = {
  access_token: "access-2",
  expires_in: 3600,
  refresh_token: "refresh-2",
  token_type: "Bearer",
}

// A credential file holding a session whose access token has `minutesLeft` to live.
const fileExpiringIn = async (
  minutesLeft: number,
  token: () => Response = () => jsonResponse(ROTATED),
  credentials: Partial<Credentials> = {}
) => {
  const filePath = await temporaryFilePath()
  const service = createService({ opened: [] }, token)
  const file = openCredentialFile({ fetch: service.fetch, now: () => NOW_MS, path: filePath })
  const saved = { ...SIGNED_IN, expiresAt: NOW_MS + minutesLeft * 60_000, ...credentials }
  await file.store.writeCredentials(saved)
  const refreshes = () => service.requests.filter((request) => request.url === FAKE_ENDPOINTS.token)
  return { file, filePath, refreshes, saved, service }
}

describe("currentCredentials", () => {
  test("returns the saved credentials when the token has comfortable lifetime left", async () => {
    const { file, saved, service } = await fileExpiringIn(25)

    expect(valueOf(await currentCredentials(file))).toEqual(saved)
    expect(service.requests).toHaveLength(0)
  })

  test("refreshes a token near expiry and persists the rotated refresh token", async () => {
    const { file, filePath, refreshes, service } = await fileExpiringIn(10)
    const credentials = valueOf(await currentCredentials(file))
    const secondHandle = openCredentialFile({
      fetch: service.fetch,
      now: () => NOW_MS,
      path: filePath,
    })

    expect(credentials).toEqual({
      ...SIGNED_IN,
      accessToken: "access-2",
      expiresAt: NOW_MS + 3_600_000,
      refreshToken: "refresh-2",
    })
    expect(
      refreshes().map((request) => new URLSearchParams(request.body).get("refresh_token"))
    ).toEqual(["refresh-1"])
    expect(await secondHandle.store.readCredentials()).toEqual(credentials)
    expect(valueOf(await secondHandle.session.accessToken())).toBe("access-2")
    expect(refreshes()).toHaveLength(1)
  })

  test("keeps the real expiry when a partial refresh rotates just the refresh token", async () => {
    const { file, saved } = await fileExpiringIn(10, () => jsonResponse({ refresh_token: "next" }))

    expect(errorOf(await currentCredentials(file)).kind).toBe("invalid-response")
    expect(await file.store.readCredentials()).toEqual({ ...saved, refreshToken: "next" })
  })

  test("recovers a failed save even when only the refresh token changed", async () => {
    const { file, refreshes } = await fileExpiringIn(10, () =>
      jsonResponse({ ...ROTATED, access_token: SIGNED_IN.accessToken })
    )
    let writable = false
    const handle = {
      ...file,
      store: {
        ...file.store,
        writeCredentials: (credentials: Credentials) =>
          writable
            ? file.store.writeCredentials(credentials)
            : Promise.reject(new Error("storage unavailable")),
      },
    }

    expect(errorOf(await currentCredentials(handle)).kind).toBe("unavailable")
    writable = true
    expect(valueOf(await currentCredentials(handle))?.refreshToken).toBe("refresh-2")
    expect(refreshes()).toHaveLength(1)
  })

  test("reports an unreadable credential file as a local failure", async () => {
    const { file } = await fileExpiringIn(10)
    await writeFile(file.path, "{")

    expect(errorOf(await currentCredentials(file)).kind).toBe("unavailable")
  })

  test("reports when even the new token has less than the requested lifetime", async () => {
    const { file } = await fileExpiringIn(10, () => jsonResponse({ ...ROTATED, expires_in: 90 }))

    expect(errorOf(await currentCredentials(file)).kind).toBe("unavailable")
    expect(await file.store.readCredentials()).toMatchObject({ refreshToken: "refresh-2" })
  })

  test("keeps a valid access-only token until its actual expiry", async () => {
    const { file, saved } = await fileExpiringIn(0.25, undefined, { refreshToken: null })

    expect(valueOf(await currentCredentials(file))).toEqual(saved)
    expect(await file.store.readCredentials()).toEqual(saved)
  })

  test("honours a caller's own minimum lifetime", async () => {
    const { file, refreshes } = await fileExpiringIn(25)
    const credentials = valueOf(await currentCredentials(file, 30 * 60_000))

    expect(credentials?.accessToken).toBe("access-2")
    expect(refreshes()).toHaveLength(1)
  })

  test("returns null when signed out, and when the refresh token is dead", async () => {
    const signedOut = openCredentialFile({
      fetch: createService({ opened: [] }).fetch,
      now: () => NOW_MS,
      path: await temporaryFilePath(),
    })
    const dead = await fileExpiringIn(10, () => jsonResponse({ error: "invalid_grant" }, 400))

    expect(valueOf(await currentCredentials(signedOut))).toBeNull()
    expect(valueOf(await currentCredentials(dead.file))).toBeNull()
    expect(await dead.file.store.readCredentials()).toBeNull()
  })

  test("reports a refresh that could not be attempted and keeps the credentials", async () => {
    const { file, saved } = await fileExpiringIn(10, () => new Response("down", { status: 503 }))

    expect(errorOf(await currentCredentials(file))).toMatchObject({
      kind: "unavailable",
      retryable: true,
    })
    expect(await file.store.readCredentials()).toEqual(saved)
  })

  test("returns credentials that cannot be refreshed as they are while they are valid", async () => {
    const { file, refreshes, saved } = await fileExpiringIn(10, undefined, { refreshToken: null })

    expect(valueOf(await currentCredentials(file))).toEqual(saved)
    expect(refreshes()).toHaveLength(0)
  })
})

// Regression tests for the review of the command and the credential file.

// The issuer's answer to the code exchange, delivered after `delayMs`.
const exchangingAfter = (browser: { readonly opened: readonly URL[] }, delayMs: number) =>
  createService(browser, async () => {
    await sleep(delayMs)
    return jsonResponse({
      access_token: "access-1",
      expires_in: 3600,
      id_token: await key.sign({
        aud: "oaiapp_new",
        email: ZOE.email,
        exp: NOW_MS / 1000 + 3600,
        iat: NOW_MS / 1000,
        iss: "https://auth.openai.com",
        name: ZOE.name,
        nonce: browser.opened.at(-1)?.searchParams.get("nonce") ?? "",
        sub: ZOE.sub,
      }),
      refresh_token: "refresh-1",
      scope: ALL_SCOPES,
      token_type: "Bearer",
    })
  })

describe("sign-in timing", () => {
  test("the browser gets its full callback timeout after slow discovery", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const service = createService(browser)
    let first = true
    const code = await runCommand(["--port", "0"], {
      fetch: async (input, init) => {
        if (first) {
          first = false
          await sleep(300)
        }
        return service.fetch(input, init)
      },
      now: () => NOW_MS,
      openBrowser: browser.open,
      path: filePath,
      print: () => null,
      timeoutMs: 150,
    })

    expect(code).toBe(0)
    expect(await browser.page).toMatchObject({ status: 200 })
  })

  test("a dependency exception cannot print a callback secret", async () => {
    const filePath = await temporaryFilePath()
    const lines: string[] = []
    const service = createService({ opened: [] })
    const code = await runCommand(["--port", "0"], {
      fetch: service.fetch,
      now: () => NOW_MS,
      openBrowser: () => Promise.reject(new Error("callback code: synthetic-secret")),
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 1000,
    })

    expect(code).toBe(1)
    expect(lines.join(" ")).not.toContain("synthetic-secret")
  })

  test("an accepted callback is completed even when the timeout passes meanwhile", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const service = exchangingAfter(browser, 400)
    const { code, output } = await run(["--port", "0"], {
      browser,
      filePath,
      service,
      timeoutMs: 150,
    })
    const { store } = openCredentialFile({
      fetch: service.fetch,
      now: () => NOW_MS,
      path: filePath,
    })

    expect(code).toBe(0)
    expect(output).not.toContain("Timed out")
    expect(output).toContain("Signed in as zoe@example.com.")
    expect(await store.readCredentials()).toMatchObject({ refreshToken: "refresh-1" })
  })

  test("a callback that arrives after the timeout is not accepted", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const service = createService(browser)
    const late = Promise.withResolvers<number | null>()
    const lines: string[] = []
    const code = await runCommand(["--port", "0"], {
      fetch: service.fetch,
      now: () => NOW_MS,
      openBrowser: (url) => {
        const authorization = new URL(url)
        const callback = `${authorization.searchParams.get("redirect_uri")}?${new URLSearchParams(
          approving(authorization.searchParams).map(([name, value]) => [name, value])
        )}`
        const arriveLate = async () => {
          await sleep(150)
          const response = await fetch(callback).catch(() => null)
          late.resolve(response?.status ?? null)
        }
        void arriveLate()
        return Promise.resolve(true)
      },
      path: filePath,
      print: (line) => {
        lines.push(line)
      },
      timeoutMs: 40,
    })
    const { store } = openCredentialFile({
      fetch: service.fetch,
      now: () => NOW_MS,
      path: filePath,
    })

    expect(code).toBe(1)
    expect(lines.at(-1)).toBe("Timed out waiting for the sign-in to finish in the browser.")
    expect(await late.promise).not.toBe(200)
    expect(await store.readCredentials()).toBeNull()
    expect(service.requests.some((request) => request.url === FAKE_ENDPOINTS.token)).toBe(false)
  })

  test("the browser still gets its page when the exchange takes longer than ten seconds", async () => {
    const filePath = await temporaryFilePath()
    const browser = createBrowser(approving)
    const { code } = await run(["--port", "0"], {
      browser,
      filePath,
      service: exchangingAfter(browser, 12_500),
      timeoutMs: 20_000,
    })

    expect(code).toBe(0)
    expect(await browser.page).toMatchObject({ status: 200 })
  }, 25_000)

  test("requires a decimal port even when another spelling coerces to an integer", async () => {
    const filePath = await temporaryFilePath()
    const outcomes = await Promise.all(
      ["", " ", "0x500", "1e4"].map((port) => run(["status", "--port", port], { filePath }))
    )
    expect(outcomes.map(({ code }) => code)).toEqual([2, 2, 2, 2])
  })

  test("refuses a port a redirect cannot use", async () => {
    const filePath = await temporaryFilePath()
    const outcomes = await Promise.all(
      ["80", "443", "1023"].map((port) => run(["--port", port], { filePath, timeoutMs: 300 }))
    )

    expect(outcomes.map(({ code }) => code)).toEqual([2, 2, 2])
    expect(outcomes.map(({ output }) => output)).toEqual(
      outcomes.map(() => "The port must be 0 (any free port) or between 1024 and 65535.")
    )
    expect(outcomes.every(({ browser }) => browser.opened.length === 0)).toBe(true)
  })
})

describe("the credential file under trouble", () => {
  test("currentCredentials reports a blocked issuer as an error, with the session still on disk", async () => {
    const outcomes = await Promise.all(
      [401, 403, 503].map(async (status) => {
        const { file, saved } = await fileExpiringIn(10)
        const blocked = openCredentialFile({
          fetch: () => Promise.resolve(new Response("blocked", { status })),
          now: () => NOW_MS,
          path: file.path,
        })
        const result = await currentCredentials(blocked)
        const onDisk = await file.store.readCredentials()
        return {
          kind: result.ok ? "ok" : result.error.kind,
          stillSaved: onDisk?.accessToken === saved.accessToken,
        }
      })
    )

    expect(outcomes).toEqual(outcomes.map(() => ({ kind: "unavailable", stillSaved: true })))
  })

  test("currentCredentials does not return credentials whose refresh could not be saved", async () => {
    const { file, filePath } = await fileExpiringIn(10)
    const directory = path.dirname(filePath)
    // With the directory read-only the refreshed set cannot replace the file.
    await chmod(directory, 0o500)
    const result = await currentCredentials(file)
    await chmod(directory, 0o700)

    expect(errorOf(result)).toMatchObject({ kind: "unavailable", retryable: true })
    expect(await file.store.readCredentials()).toMatchObject({ refreshToken: "refresh-1" })
  })

  test("concurrent writes through two spellings of the same path preserve both keys", async () => {
    const filePath = await temporaryFilePath()
    const first = createFileStorageArea(filePath)
    const second = createFileStorageArea(`${path.dirname(filePath)}/./store.json`)
    await Promise.all([first.set("a", "one"), second.set("b", "two")])

    expect(await first.get("b")).toBe("two")
    expect(await second.get("a")).toBe("one")
  })
})

describe("file-backed session isolation", () => {
  test("a directory at the credential path fails the read", async () => {
    const filePath = await temporaryFilePath()
    const area = createFileStorageArea(path.dirname(path.dirname(filePath)))

    await expect(area.get("missing")).rejects.toThrow()
  })

  test("only own keys exist, including when a stored key is named __proto__", async () => {
    const area = createFileStorageArea(await temporaryFilePath())
    expect(await area.get("constructor")).toBeNull()
    await area.set("__proto__", "one")
    await area.set("ordinary", "two")
    expect(await area.get("__proto__")).toBe("one")
    await area.remove("__proto__")
    expect(await area.get("__proto__")).toBeNull()
  })

  test("a second Node.js process waits for an in-flight rotation and reuses its result", async () => {
    const filePath = await temporaryFilePath()
    const entered = Promise.withResolvers<null>()
    const proceed = Promise.withResolvers<null>()
    const service = createService({ opened: [] }, async () => {
      entered.resolve(null)
      await proceed.promise
      return jsonResponse(ROTATED)
    })
    const file = openCredentialFile({ fetch: service.fetch, now: () => NOW_MS, path: filePath })
    await file.store.writeCredentials({ ...SIGNED_IN, expiresAt: NOW_MS })
    const refreshing = file.session.accessToken()
    await entered.promise
    // This process has no working issuer. Its only way to succeed is to wait for the rotation.
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import { openCredentialFile } from "./credential-file.ts"
      const file = openCredentialFile({
        fetch: async () => new Response(null, { status: 503 }),
        now: () => ${NOW_MS},
        path: process.argv[1],
      })
      const getting = file.session.accessToken()
      process.stdout.write("started\\n")
      const token = await getting
      process.exitCode = token.ok && token.value === "access-2" ? 0 : 1
    `,
        filePath,
      ],
      { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] }
    )
    const exited = once(child, "close")
    try {
      await Promise.race([once(child.stdout, "data"), exited])
      await sleep(100)
    } finally {
      proceed.resolve(null)
    }
    expect(valueOf(await refreshing)).toBe("access-2")
    const [code] = await exited
    expect(code).toBe(0)
  })
})
