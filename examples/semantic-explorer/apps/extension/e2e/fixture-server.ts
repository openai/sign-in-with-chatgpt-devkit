/** A static server for the saved fixture pages, bound to loopback on an OS-assigned port. */
import path from "node:path"

/** Absolute path of the fixtures directory. */
export const FIXTURES_DIR = path.join(import.meta.dir, "fixtures")

/** A running fixture server. `baseURL` ends with "/", so `new URL("essay.html", baseURL)` works. */
export type FixtureServer = { readonly baseURL: string; readonly stop: () => Promise<void> }

const resolveFixture = (pathname: string): string | undefined => {
  const resolved = path.normalize(path.join(FIXTURES_DIR, decodeURIComponent(pathname)))
  return resolved.startsWith(FIXTURES_DIR + path.sep) ? resolved : undefined
}

/** Starts serving `FIXTURES_DIR` on `127.0.0.1`. */
export const startFixtureServer = (): FixtureServer => {
  const server = Bun.serve({
    fetch: async (request) => {
      const resolved = resolveFixture(new URL(request.url).pathname)
      const file = resolved === undefined ? undefined : Bun.file(resolved)
      if (file === undefined || !(await file.exists())) {
        return new Response("Not found", { status: 404 })
      }
      return new Response(file)
    },
    hostname: "127.0.0.1",
    port: 0,
  })
  return { baseURL: server.url.href, stop: () => server.stop(true) }
}
