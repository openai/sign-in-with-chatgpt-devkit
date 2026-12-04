/**
 * The numeric rules an outline and its points are held to.
 *
 * The instruction strings state their own, tighter numbers in prose and do not interpolate these,
 * so the prompts stay plain text that is easy to revise. A test fails when a prompt asks for more
 * than a limit allows.
 */

/** A gist is at most this many words. The outline parser cuts a longer one. */
export const MAX_GIST_WORDS = 50

/**
 * A point is at most this many words. Reported by verification, never cut. The prompt asks for 16,
 * which leaves a point that runs a word or two over still inside the rule.
 */
export const MAX_POINT_WORDS = 20
