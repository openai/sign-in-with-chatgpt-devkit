import { once } from "node:events"
import { Server } from "node:http"
import type { AddressInfo } from "node:net"

import { createAdaptorServer } from "@hono/node-server"

export const startLoopbackServer = async ({
  fetch,
  idleTimeout,
  port = 0,
}: {
  readonly fetch: (request: Request) => Response | Promise<Response>
  readonly idleTimeout?: number
  readonly port?: number
}) => {
  const server = createAdaptorServer({ fetch, overrideGlobalObjects: false })
  if (!(server instanceof Server)) {
    throw new TypeError("Expected an HTTP/1.1 loopback server")
  }
  if (idleTimeout !== undefined) {
    server.setTimeout(idleTimeout * 1000)
  }
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  // SAFETY: listen() was passed a numeric TCP port, so address() cannot return a named pipe.
  const address = server.address() as AddressInfo | null
  if (address === null) {
    server.close()
    throw new Error("Expected a TCP loopback address")
  }
  let stopped: Promise<unknown> | undefined
  const stop = async (force = false): Promise<void> => {
    if (stopped === undefined) {
      stopped = once(server, "close")
      server.close()
    }
    if (force) {
      server.closeAllConnections()
    }
    await stopped
  }
  return { port: address.port, stop, url: new URL(`http://127.0.0.1:${address.port}/`) }
}
