/** A run of consecutive blocks, by 1-based block index. Both ends are inclusive. */
export type BlockRange = {
  readonly start: number
  readonly end: number
}

/** One major move of the page: a row at the Outline level. */
export type Movement = {
  /** 1-based position in the outline. */
  readonly id: number
  readonly range: BlockRange
  readonly heading: string
  /** A sentence on what the movement says. Empty when the model gave none. */
  readonly gist: string
}

/**
 * One point under a movement: a terse statement taken from a run of its blocks. The type is named
 * for the retold paragraph this level used to hold.
 */
export type CompactParagraph = {
  /**
   * The source blocks the point comes from. Always inside its movement's range; points may share
   * blocks, and each starts at or after the start of the one before it.
   */
  readonly range: BlockRange
  readonly text: string
}

/** Writes a range the way the prompts and the model do: `19..21`, or `22` for a single block. */
export const formatRange = (range: BlockRange): string =>
  range.start === range.end ? `${range.start}` : `${range.start}..${range.end}`
