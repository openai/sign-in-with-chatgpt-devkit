import { expect, test } from "bun:test"

import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"

import { createMemoryArea } from "../storage/memory-area"
import { clickRecord } from "./click-record"

test("a panel consuming a stale click preserves later clicks in both windows", async () => {
  const area = createMemoryArea()
  const lock = createInProcessLock()
  const first = clickRecord(1, area, lock)
  const second = clickRecord(2, area, lock)
  const old = { at: 10, tabId: 101 }
  const newer = { ...old, at: 11 }
  const other = { ...old, tabId: 102 }
  await first.write(old)
  await Promise.all([first.write(newer), first.consume(old), second.write(other)])
  expect(await first.read()).toEqual(newer)
  expect(await second.read()).toEqual(other)
  expect(await Promise.all([first.consume(newer), first.consume(newer)])).toEqual([true, false])
  expect(await first.read()).toBeNull()
  expect(await second.read()).toEqual(other)
})
