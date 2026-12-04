/**
 * Test support: splits model output into the uneven pieces a stream delivers, from a seed, so a
 * chunking that breaks a parser can be replayed by its seed.
 */

const MODULUS = 2 ** 32

/** Returns a deterministic generator of numbers in [0, 1). */
export const createRandom = (seed: number): (() => number) => {
  let state = seed % MODULUS

  return () => {
    // A linear congruential step whose product stays below 2^53, so it is exact in a double.
    state = (state * 1_664_525 + 1_013_904_223) % MODULUS

    return state / MODULUS
  }
}

/** Splits text into chunks of 1 to `maxChunk` characters, chosen by the seed. */
export const chunkBySeed = (text: string, seed: number, maxChunk = 24): string[] => {
  const random = createRandom(seed)
  const chunks: string[] = []
  let at = 0

  while (at < text.length) {
    const size = 1 + Math.floor(random() * maxChunk)
    chunks.push(text.slice(at, at + size))
    at += size
  }

  return chunks
}

/** Every way these tests feed one text: whole, a character at a time, and by many seeds. */
export const chunkings = (text: string, seeds = 150): string[][] => [
  [text],
  [...text],
  ...Array.from({ length: seeds }, (_, seed) => chunkBySeed(text, seed + 1, 1 + (seed % 40))),
]
