import type { Block, BlockKind } from "@semantic-explorer/outline/block"
import { describe, expect, test } from "vitest"

import { fingerprintBlocks } from "./fingerprint"

const block = (kind: BlockKind, level: number, text: string, index = 1): Block => ({
  index,
  kind,
  level,
  text,
})

const KINDS: readonly BlockKind[] = [
  "heading",
  "text",
  "list-item",
  "quote",
  "code",
  "table",
  "image",
]

describe("fingerprintBlocks", () => {
  test("three changed characters in otherwise identical blocks invalidate the cache key", () => {
    expect(fingerprintBlocks([block("text", 0, "Entry 文日本 in the index.")])).not.toBe(
      fingerprintBlocks([block("text", 0, "Entry 斈敃眉 in the index.")])
    )
  })

  test("the same text in every kind of block has a different fingerprint", () => {
    const fingerprints = KINDS.map((kind) => fingerprintBlocks([block(kind, 0, "An example.")]))
    expect(new Set(fingerprints).size).toBe(KINDS.length)
  })

  test("the same heading at another level has a different fingerprint", () => {
    expect(fingerprintBlocks([block("heading", 2, "An example.")])).not.toBe(
      fingerprintBlocks([block("heading", 3, "An example.")])
    )
  })

  test("text moved across a block boundary has a different fingerprint", () => {
    expect(fingerprintBlocks([block("text", 0, "ab"), block("text", 0, "c", 2)])).not.toBe(
      fingerprintBlocks([block("text", 0, "a"), block("text", 0, "bc", 2)])
    )
  })

  test("the same caption over another picture has a different fingerprint", () => {
    const caption = block("image", 0, "Figure 1.")
    expect(fingerprintBlocks([{ ...caption, src: "https://example.org/a.png" }])).not.toBe(
      fingerprintBlocks([{ ...caption, src: "https://example.org/b.png" }])
    )
    expect(fingerprintBlocks([caption], ["a"])).not.toBe(fingerprintBlocks([caption], ["b"]))
  })

  test("a block's links do not change the fingerprint", () => {
    const paragraph = block("text", 0, "See the ledger.")
    const links = [{ href: "https://example.org/ledger?visit=7", text: "the ledger" }]
    expect(fingerprintBlocks([{ ...paragraph, links }])).toBe(fingerprintBlocks([paragraph]))
  })

  test("equal blocks have equal fingerprints, and the block count leads", () => {
    const blocks = [block("heading", 1, "Title"), block("text", 0, "Body.", 2)]
    expect(fingerprintBlocks(blocks)).toBe(fingerprintBlocks(structuredClone(blocks)))
    expect(fingerprintBlocks(blocks).startsWith("2-")).toBe(true)
    expect(fingerprintBlocks([]).startsWith("0-")).toBe(true)
  })
})
