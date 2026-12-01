import { describe, expect, test } from "bun:test"

import { createInProcessLock } from "./platform.ts"

describe("createInProcessLock", () => {
  test("runs tasks with the same name one at a time, in order", async () => {
    const lock = createInProcessLock()
    const log: string[] = []
    const task = (name: string) => async () => {
      log.push(`${name} start`)
      await Promise.resolve()
      await Promise.resolve()
      log.push(`${name} end`)
      return name
    }

    const results = await Promise.all([
      lock("credentials", task("a")),
      lock("credentials", task("b")),
      lock("credentials", task("c")),
    ])

    expect(results).toEqual(["a", "b", "c"])
    expect(log).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"])
  })

  test("does not make tasks with different names wait for each other", async () => {
    const lock = createInProcessLock()
    const { promise: gate, resolve: open } = Promise.withResolvers<string>()

    const blocked = lock("one", () => gate)
    expect(await lock("two", () => Promise.resolve("ran"))).toBe("ran")
    open("released")
    expect(await blocked).toBe("released")
  })

  test("releases the lock when a task fails", async () => {
    const lock = createInProcessLock()

    const failed = lock("credentials", () => Promise.reject(new Error("boom")))
    const next = lock("credentials", () => Promise.resolve("after"))

    await expect(failed).rejects.toThrow("boom")
    expect(await next).toBe("after")
  })
})
