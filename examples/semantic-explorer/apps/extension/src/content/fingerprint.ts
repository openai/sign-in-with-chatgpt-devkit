import type { Block } from "@semantic-explorer/outline/block"

const UINT32 = 2 ** 32

// Math.imul converts its arguments to int32, so the running value wraps modulo 2^32 on every step
// without bitwise operators (which the lint rules forbid) or a float `%` per character, which is
// ten times slower on a long article.
const step = (hash: number, multiplier: number, code: number): number =>
  Math.imul(hash, multiplier) + code

const toUint32 = (hash: number): number => (Math.imul(hash, 1) + UINT32) % UINT32

/**
 * A fast non-cryptographic fingerprint of the blocks' kinds, levels and texts: two 32-bit
 * accumulators and the block count, in base 36. Everything the outline is built from
 * goes in, because the fingerprint keys the outline cache: a table and a paragraph with the same
 * words, or the same heading at another level, are different pages to the model. So is the same
 * page with another picture: `identities[n]` says which picture image block `blocks[n]` shows, by
 * default its `src`. A block's links are left out; they do not change what the outline says.
 */
export const fingerprintBlocks = (
  blocks: readonly Block[],
  identities: readonly string[] = blocks.map((block) => block.src ?? "")
): string => {
  let low = 0x81_1c_9d_c5
  let high = 5381
  const mix = (code: number): void => {
    low = step(low, 31, code)
    // Two polynomials over the same character stream admit cancelling edits as short as three
    // characters. Mix the squared code into the second accumulator so edits weigh differently.
    high = step(high, 131, Math.imul(code, code))
  }
  const mixString = (value: string): void => {
    for (let position = 0; position < value.length; position += 1) {
      mix(value.codePointAt(position) ?? 0)
    }
  }
  for (const [position, block] of blocks.entries()) {
    mixString(block.kind)
    mix(block.level)
    // The length marks where the text ends, so text cannot pass for the start of the next block.
    mix(block.text.length)
    mixString(block.text)
    if (block.kind === "image") {
      const identity = identities[position] ?? ""
      mix(identity.length)
      mixString(identity)
    }
  }
  return `${blocks.length.toString(36)}-${toUint32(low).toString(36)}-${toUint32(high).toString(36)}`
}
