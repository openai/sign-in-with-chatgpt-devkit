import { expect, test } from "bun:test"

import type { Block } from "./block.ts"
import { splitAtHeadings } from "./section-split.ts"
import type { Run } from "./section-split.ts"

const fitsOneBlock = (run: Run): boolean => run.to - run.from <= 1

test("can return a large section's runs without a call argument per run", () => {
  const length = 1_000_000
  const blocks = Array.from({ length: length + 2 }, (_, position): Block => ({
    index: position + 1,
    kind: position === length ? "heading" : "text",
    level: position === length ? 2 : 0,
    text: "word",
  }))
  const runs = splitAtHeadings(blocks, fitsOneBlock, fitsOneBlock)

  expect(runs).toHaveLength(length + 1)
  expect(runs.at(-1)).toEqual({ from: length, to: length + 2 })
})
