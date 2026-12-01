import { expect, test } from "bun:test"

import { createBrowserScheduler } from "./browser-scheduler"

test("a hidden panel releases every missed animation frame when its timer runs", () => {
  const frames = new Map<number, () => void>()
  const timers = new Map<number, () => void>()
  const scheduler = createBrowserScheduler({
    cancelAnimationFrame: (id) => frames.delete(id),
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (task) => {
      frames.set(1, task)
      return 1
    },
    setTimeout: (task) => {
      timers.set(2, task)
      return 2
    },
  })
  let calls = 0
  scheduler.frame(() => {
    calls += 1
  })
  timers.get(2)?.()
  expect(frames.size).toBe(0)
  expect(calls).toBe(1)

  scheduler.frame(() => {
    calls += 1
  })
  frames.get(1)?.()
  expect(timers.size).toBe(0)
  expect(calls).toBe(2)
})
