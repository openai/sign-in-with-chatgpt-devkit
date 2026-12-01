import { describe, expect, test } from "bun:test"

import { createFrameBatcher } from "./frame-batcher"
import type { FrameScheduler } from "./frame-batcher"

const createManualFrames = () => {
  let tasks: (() => void)[] = []
  const scheduler: FrameScheduler = {
    frame: (task) => tasks.push(task),
    macrotask: (task) => task(),
  }
  const runFrame = (): void => {
    const due = tasks
    tasks = []
    for (const task of due) {
      task()
    }
  }
  return { pending: () => tasks.length, runFrame, scheduler }
}

describe("createFrameBatcher", () => {
  test("applies everything added before a frame in one call, in order", () => {
    const frames = createManualFrames()
    const applied: (readonly number[])[] = []
    const batcher = createFrameBatcher<number>(frames.scheduler, (items) => applied.push(items))

    batcher.add(1)
    batcher.add(2)
    batcher.add(3)
    expect(applied).toEqual([])
    expect(frames.pending()).toBe(1)

    frames.runFrame()
    expect(applied).toEqual([[1, 2, 3]])

    batcher.add(4)
    frames.runFrame()
    expect(applied).toEqual([[1, 2, 3], [4]])
  })

  test("flush applies at once, and the frame that was scheduled then has nothing to do", () => {
    const frames = createManualFrames()
    const applied: (readonly string[])[] = []
    const batcher = createFrameBatcher<string>(frames.scheduler, (items) => applied.push(items))

    batcher.add("a")
    batcher.flush()
    expect(applied).toEqual([["a"]])

    frames.runFrame()
    batcher.flush()
    expect(applied).toEqual([["a"]])
  })
})
