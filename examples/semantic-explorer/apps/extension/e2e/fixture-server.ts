/** A static server for the saved fixture pages, bound to loopback on an OS-assigned port. */
import { readFile } from "node:fs/promises"
import path from "node:path"

import { startLoopbackServer } from "./loopback-server"

/** Absolute path of the fixtures directory. */
export const FIXTURES_DIR = path.join(import.meta.dirname, "fixtures")

/** A running fixture server. `baseURL` ends with "/", so `new URL("essay.html", baseURL)` works. */
export type FixtureServer = { readonly baseURL: string; readonly stop: () => Promise<void> }

const resolveFixture = (pathname: string): string | undefined => {
  const resolved = path.normalize(path.join(FIXTURES_DIR, decodeURIComponent(pathname)))
  return resolved.startsWith(FIXTURES_DIR + path.sep) ? resolved : undefined
}

/** Starts serving `FIXTURES_DIR` on `127.0.0.1`. */
const contentTypes = new Map([
  [".css", "text/css"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
])

export const startFixtureServer = async (): Promise<FixtureServer> => {
  const server = await startLoopbackServer({
    fetch: async (request) => {
      const resolved = resolveFixture(new URL(request.url).pathname)
      const file = resolved === undefined ? null : await readFile(resolved).catch(() => null)
      if (resolved === undefined || file === null) {
        return new Response("Not found", { status: 404 })
      }
      const contentType = contentTypes.get(path.extname(resolved)) ?? "application/octet-stream"
      return new Response(new Uint8Array(file), { headers: { "content-type": contentType } })
    },
  })
  return { baseURL: server.url.href, stop: () => server.stop(true) }
}
