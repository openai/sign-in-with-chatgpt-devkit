import { setTimeout as sleep } from "node:timers/promises"

import { expect, test } from "vitest"

import { stringArea } from "./string-area"

test("the trusted-context gate precedes every credential write and fails closed after a restart", async () => {
  let writes = 0
  const browser = {
    get: () => Promise.resolve({}),
    remove: () => Promise.resolve(),
    set: () => {
      writes += 1
      return Promise.resolve()
    },
  }
  const first = Promise.withResolvers<undefined>()
  const initial = stringArea(browser, first.promise)
  const writing = initial.set("credentials", "fake")
  await sleep(0)
  expect(writes).toBe(0)
  first.resolve(undefined)
  await writing
  expect(writes).toBe(1)
  const restarted = stringArea(browser, Promise.reject(new Error("Denied")))
  await sleep(0)
  expect(await Promise.allSettled([restarted.set("credentials", "other")])).toMatchObject([
    { status: "rejected" },
  ])
  expect(writes).toBe(1)
})
