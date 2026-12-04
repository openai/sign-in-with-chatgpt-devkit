/** Summaries and plain-text tables for the benchmark. */

/** The middle value of `values` (the mean of the middle two for an even count), or NaN. */
export const median = (values: readonly number[]): number => {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length === 0) {
    return Number.NaN
  }
  const upper = sorted[middle] ?? Number.NaN
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? Number.NaN) + upper) / 2
}

/** The largest of `values`, or NaN for none. */
export const worst = (values: readonly number[]): number =>
  values.length === 0 ? Number.NaN : Math.max(...values)

/** Milliseconds as a whole number, or "–" when not measured. */
export const formatMs = (value: number): string =>
  Number.isNaN(value) ? "–" : Math.round(value).toLocaleString("en-US")

/** Lays `rows` out as a fixed-width table under `header`, right-aligning every column but the first. */
export const table = (header: readonly string[], rows: readonly (readonly string[])[]): string => {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => (row[column] ?? "").length))
  )
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0)
      )
      .join("  ")
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join(
    "\n"
  )
}
