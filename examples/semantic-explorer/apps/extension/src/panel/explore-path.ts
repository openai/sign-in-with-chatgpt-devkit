/**
 * The address of a node that can be explored: a point, or an explore bullet below one.
 *
 * A point's path is `"<sectionStart>/<part>.<index>"`, and each explore level below it adds
 * `"/<bulletIndex>"`, so `23/0.4/2/1` is bullet 1 of the bullets explored from bullet 2 of the
 * bullets explored from point 4 of part 0 of the section that starts at block 23.
 */
export type ExplorePath = string

/** A path taken apart. */
export type ParsedExplorePath = {
  /** The section's row key: its first block. */
  readonly start: number
  /** The point's part within the section. */
  readonly part: number
  /** The point's position within its part. */
  readonly index: number
  /** The explore bullet chosen at each level below the point, top level first. */
  readonly bullets: readonly number[]
}

/** The depth of a point, as `data-osz-depth` counts it: sections are 1, points 2. */
const POINT_DEPTH = 2

const POINT = /^(?<start>\d+)\/(?<part>\d+)\.(?<index>\d+)(?<rest>(?:\/\d+)*)$/u

/** The path of a point. */
export const pointPath = (start: number, part: number, index: number): ExplorePath =>
  `${start}/${part}.${index}`

/** The path of bullet `bulletIndex` among those explored from `parent`. */
export const childPath = (parent: ExplorePath, bulletIndex: number): ExplorePath =>
  `${parent}/${bulletIndex}`

/** Takes a path apart, or returns `null` when it is not one. */
export const parseExplorePath = (path: string): ParsedExplorePath | null => {
  const groups = POINT.exec(path)?.groups
  if (groups === undefined) {
    return null
  }
  const { index, part, rest = "", start } = groups
  return {
    bullets: rest === "" ? [] : rest.slice(1).split("/").map(Number),
    index: Number(index),
    part: Number(part),
    start: Number(start),
  }
}

/** The path of the node `path` was explored from, or `null` for a point. */
export const parentPath = (path: ExplorePath): ExplorePath | null => {
  const parsed = parseExplorePath(path)
  if (parsed === null || parsed.bullets.length === 0) {
    return null
  }
  return path.slice(0, path.lastIndexOf("/"))
}

/** The depth of the node at `path`: 2 for a point, 3 for its explore bullets, and so on. */
export const nodeDepth = (path: ExplorePath): number =>
  POINT_DEPTH + (parseExplorePath(path)?.bullets.length ?? 0)

/** The section a path belongs to, or `null` when it is not a path. */
export const sectionOf = (path: ExplorePath): number | null => parseExplorePath(path)?.start ?? null

/** Whether `path` is `ancestor` or lies below it. */
export const isWithin = (path: ExplorePath, ancestor: ExplorePath): boolean =>
  path === ancestor || path.startsWith(`${ancestor}/`)
