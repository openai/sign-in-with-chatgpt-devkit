import { breakdownOf, formatTokenCount } from "../settings/usage-storage"
import { usePanel } from "./panel-context"
import { SettingsGroup } from "./settings-group"

// Harmonious OKLCH palette tuned for both light and dark surfaces: input (blue), cached input
// (emerald), and output (violet).
const TONE = {
  cached: "bg-[oklch(0.62_0.15_162)] dark:bg-[oklch(0.70_0.14_162)]",
  input: "bg-[oklch(0.58_0.16_255)] dark:bg-[oklch(0.68_0.15_255)]",
  output: "bg-[oklch(0.60_0.17_295)] dark:bg-[oklch(0.70_0.15_295)]",
} as const

type MetricProps = {
  readonly count: number
  readonly dot: string
  readonly id: string
  readonly label: string
}

const Metric = ({ count, dot, id, label }: MetricProps) => (
  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 @[20rem]:flex-col @[20rem]:items-start @[20rem]:gap-1 @[20rem]:px-2.5 @[20rem]:py-3 @[24rem]:px-3.5">
    <dt className="text-muted-foreground flex max-w-full items-center gap-1.5 text-xs">
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${dot}`} />
      <span className="truncate">{label}</span>
    </dt>
    <dd
      className="text-foreground text-[1.0625rem] leading-tight font-semibold tracking-[-0.02em] tabular-nums"
      data-osz-usage={id}
      title={count.toLocaleString("en-US")}
    >
      {formatTokenCount(count)}
    </dd>
  </div>
)

/**
 * Cumulative token usage for the signed-in account: total input, cached input, and output tokens,
 * paired with a proportional breakdown bar and cache-hit badge.
 */
export const UsageSettings = () => {
  const signedIn = usePanel((state) => state.account.state === "signed-in")
  const usage = usePanel((state) => state.usage)
  if (!signedIn) {
    return null
  }
  const breakdown = breakdownOf(usage)

  return (
    <SettingsGroup title="Usage">
      <div className="@container">
        <div className="px-3.5 pt-3.5 pb-3.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span
                className="text-foreground text-[1.375rem] leading-none font-semibold tracking-[-0.025em] tabular-nums"
                data-osz-usage="total"
              >
                {breakdown.totalTokens.toLocaleString("en-US")}
              </span>
              <span className="text-muted-foreground text-xs font-medium">tokens</span>
            </div>
          </div>
          <div
            aria-hidden="true"
            className="bg-muted dark:bg-foreground/[0.08] mt-3 flex h-2 w-full overflow-hidden rounded-full"
          >
            {breakdown.uncachedInputTokens > 0 ? (
              <div
                className={`h-full min-w-1.5 transition-[width] duration-300 ease-out ${TONE.input}`}
                style={{ width: `${breakdown.uncachedShare}%` }}
                title={`Uncached input: ${breakdown.uncachedInputTokens.toLocaleString("en-US")}`}
              />
            ) : null}
            {breakdown.cachedInputTokens > 0 ? (
              <div
                className={`h-full min-w-1.5 transition-[width] duration-300 ease-out ${TONE.cached}`}
                style={{ width: `${breakdown.cachedShare}%` }}
                title={`Cached input: ${breakdown.cachedInputTokens.toLocaleString("en-US")}`}
              />
            ) : null}
            {breakdown.outputTokens > 0 ? (
              <div
                className={`h-full min-w-1.5 transition-[width] duration-300 ease-out ${TONE.output}`}
                style={{ width: `${breakdown.outputShare}%` }}
                title={`Output: ${breakdown.outputTokens.toLocaleString("en-US")}`}
              />
            ) : null}
          </div>
        </div>
        <dl className="border-border/60 divide-border/60 grid grid-cols-1 divide-y border-t @[20rem]:grid-cols-[1fr_1.24fr_1fr] @[20rem]:divide-x @[20rem]:divide-y-0 @[24rem]:grid-cols-3">
          <Metric count={usage.inputTokens} dot={TONE.input} id="input" label="Input" />
          <Metric
            count={usage.cachedInputTokens}
            dot={TONE.cached}
            id="cached-input"
            label="Input (Cached)"
          />
          <Metric count={usage.outputTokens} dot={TONE.output} id="output" label="Output" />
        </dl>
      </div>
    </SettingsGroup>
  )
}
