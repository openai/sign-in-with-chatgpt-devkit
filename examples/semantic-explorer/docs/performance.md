# Performance

This page records how fast semantic-explorer is, which design choices ("levers") were measured to get there, and what the ChatGPT plan route refuses. Every number below was measured unless a section says otherwise.

All of these numbers were measured on a build from before the final round of review fixes (content script, outline package, auth and integration layer). They have not been retaken on the final build. Each table says how many runs a number rests on. The final 5-runs-per-fixture table was not run, to save the plan's allowance: `just bench` reproduces it on the current build (see the end of the page).

## How the numbers were taken

The benchmark (`apps/extension/e2e/bench.ts`) loads the built extension into Playwright's Chromium, signs it in with a live ChatGPT session, and serves the fixture pages from a local server. Each run opens a fixture in a fresh tab, simulates a toolbar click (the worker's own click handler is dispatched, so the click is recorded as for a real one), opens the side panel page pinned to that tab in the foreground, and reads the panel's `osz:` performance marks. Times "from the click" start at the click record's timestamp. Every run uses its own page URL, so no run is served from another's cache.

Unless a lever says otherwise, the configuration is the one the extension ships: the first model the account lists, the reasoning effort the panel selects for it by default (the model's own default), the default service tier, line-oriented streaming, up to 8 outline windows and up to 8 requests in flight.

The benchmark runs headless. Headed and headless were compared once on the essay (2 runs each): stream overhead was 3 ms headless and 6 ms headed, first row 1.9 s and 2.1 s, complete 7.0 s and 6.8 s, cached revisit 44 ms and 36 ms. The differences are within run-to-run spread and change no verdict, and headless leaves the user's screen alone.

The harness opens the panel page itself right after the simulated click, which a real side panel does in about the same time. Model latency dominates every model-bound metric: the same configuration varies by several hundred milliseconds between runs, so differences smaller than that between two levers' p50s are noise at three runs per side.

## Metrics per fixture

Milliseconds, p50 and worst, at the shipped configuration. These are pooled from every run of that configuration the benchmark made: the metrics runs, the default side of each lever, and the default tier in the tier table. That gives 14 runs on the essay, 12 on docs and 3 on Wikipedia; `n` is given where a metric rests on fewer (the essay's compact and revisit cells also include a later one-run smoke test).

| Metric | essay p50 | worst | docs p50 | worst | wikipedia p50 | worst | Bound (GOAL.md R6) |
| --- | --: | --: | --: | --: | --: | --: | --- |
| Extraction, DOM to blocks (in the panel's run) | 3 | 3 | 7 | 8 | 16 | 16 | p50 ≤ 30 on the long fixture: holds |
| Stream overhead: chunk completing the first heading to that row painted | 5 | 32 | 6 | 15 | 7 | 7 | p50 ≤ 50: holds |
| Click to first outline row painted | 2,028 | 2,760 | 1,797 | 2,007 | 1,535 | 1,599 | recorded |
| Click to every row having its heading and final range | 6,940 | 8,051 | 4,479 | 6,249 | 4,235 | 4,897 | recorded |
| Click to complete outline painted, every gist done | 6,949 | 8,054 | 4,482 | 6,252 | 4,238 | 4,903 | recorded |
| Zoom to first compact paragraph painted | 1,743 (n=3) | 1,805 | 1,449 (n=3, longest movement) | 1,689 | not measured |  | recorded |
| Cached revisit: panel open to outline painted, no request to the API | 46 (n=6) | 50 | not measured |  | not measured |  | p50 ≤ 150: holds where measured |

- **Outline shape:** the essay ran as 1 window with 6 movements and 1 request in flight. Docs ran as 5 windows with 8 to 10 movements and 5 in flight. Wikipedia ran as 7 windows with 13 or 14 movements and 7 in flight; its page-wide Compact level in the R4 test reached 8 requests in flight.
- **First row against complete on the long fixture:** 1,535 of 4,238 ms, 36%, within GOAL.md's bound of at most half.
- **First row against the best lever configuration:** no lever configuration painted the first row faster than the shipped one by more than run-to-run spread. The fastest set of runs on the essay (1,784, the effort lever's default side) is itself the shipped configuration, and the pooled 2,028 is within 15% of it. On docs the best was 1,784 (up to 8 windows) against the pooled 1,797; on Wikipedia, one window was slower (2,014).
- **Extraction in the content script alone:** on the long fixture it is 13–14 ms (median of 7 runs in `e2e/extraction.test.ts`). The panel's `osz:extracted` time above also includes messaging.
- **Cached revisits on docs and Wikipedia** were checked for correctness (cache hit, no API request) by `e2e/scroll.test.ts` but not timed.

### Live pages

One run each through the panel (`OSZ_LIVE=1 npm run e2e -w @semantic-explorer/extension -- live-pages.test.ts`), milliseconds from the click:

| Page | Blocks | Movements | Windows | In flight | First row | Every heading | Complete |
| --- | --: | --: | --: | --: | --: | --: | --: |
| paulgraham.com/taste.html (two-phase: structure, then a gist request per movement) | 87 | 8 | 1 | 8 | 2,135 | 4,230 | 6,987 |
| paulgraham.com/articles.html (a list of links) | 235 | 4 | 1 | 1 | 2,516 | 6,005 | 6,005 |

## Per service tier

Service tier is the user's speed setting, not a lever the project picks. The first listed model offers the default tier and two others; each was run three times on the essay and the docs fixture (milliseconds from the click).

| Tier      | Fixture | First row p50 | worst | Every heading p50 | Complete p50 | worst |
| --------- | ------- | ------------: | ----: | ----------------: | -----------: | ----: |
| default   | essay   |         2,030 | 2,648 |             6,983 |        6,999 | 7,438 |
| default   | docs    |         1,702 | 1,842 |             4,488 |        4,491 | 6,252 |
| priority  | essay   |         1,942 | 2,063 |             5,288 |        5,290 | 5,376 |
| priority  | docs    |         1,489 | 1,581 |             3,270 |        3,272 | 5,254 |
| ultrafast | essay   |         1,317 | 2,832 |             2,867 |        2,868 | 4,341 |
| ultrafast | docs    |         1,314 | 1,347 |             2,564 |        2,585 | 2,878 |

## Levers

Each lever was measured with everything else at the shipped configuration, three runs per side unless noted, on the cheapest fixture that shows it. Times are p50 in milliseconds from the toolbar click; "complete" is the whole outline painted, every gist included.

| Lever | Fixture | Before | After | Verdict |
| --- | --- | --- | --- | --- |
| Model choice | essay | second listed model: first row 2,819, complete 7,683; third listed model: first row 2,236, complete 5,424 | first listed model: first row 2,026, complete 6,809 | Adopted as the default: the first listed model paints the first row soonest. The third listed model finishes the outline sooner but paints its first row later. The model is the user's choice in the panel. |
| Reasoning effort | essay | the model's next effort up ("medium"): first row 1,966, complete 6,774 | the model's default effort, its lowest ("low"): first row 1,784, complete 6,662 | Adopted: the default effort is slightly faster, and the next one up bought nothing on this fixture. |
| Block grain versus sentence grain | essay, one call each way | sentences (98 units): 12,043 input characters, 3,629 input tokens, first row 1,920, total 7,015 | blocks (18 units): 4,393 characters, 1,780 tokens, first row 1,881, total 7,128 | Adopted (blocks): half the input tokens for the same latency, and block ranges are what the panel scrolls to. |
| Line-oriented streaming versus waiting for the full response | docs | waiting: first row 2,486, complete 4,427 | streaming: first row 1,809, complete 3,845 | Adopted: rows paint as each window streams instead of when it ends. |
| Extraction at the click versus at panel load | wikipedia, 7 cached clicks per side, no model calls | at panel load: click to blocks in the panel 89 | at the click: 87 | Rejected and removed: no gain (on the essay, 1 ms of extraction, the sides measured 61 and 63), because the panel page's own load takes as long as the extraction, and extracting at the click risks reading the page mid-load. Measured on a build that still had the switch. |
| Connection prewarm | essay, each run in a fresh browser with no open connection | off: first row 2,057, request to first token 1,687, complete 6,900 | on: first row 2,182, request to first token 1,788, complete 7,352 | Rejected and removed: the connection setup it saves is smaller than the run-to-run spread of the model's first token, and off measured no slower. The model list is still fetched when none is cached, since the pickers need it. Measured on a build that still had the switch. |
| Parallel versus sequential requests | docs | 1 in flight: first row 2,847, complete 16,440; compact of the longest movement 15,976 | 8 in flight: first row 1,883, complete 4,855; compact 10,756 | Adopted: outline windows and compact parts run side by side. |
| Parallel windows versus one window | docs | one window: first row 2,419, every heading 4,131, complete 7,479 | up to 8 (5 used): first row 1,784, every heading 4,919, complete 4,923 | Adopted: the whole outline is done 2.6 s sooner. |
| Parallel windows versus one window | wikipedia | one window: first row 2,014, every heading 4,726, complete 9,377, 51,380 input tokens | up to 8 (7 used): first row 1,535, every heading 4,235, complete 4,238, 26,086 input tokens | Adopted: half the time and half the input. |
| The cache | essay | miss: complete 6,809 | hit: panel open to outline painted 48, no request to the API | Adopted. |

The time to the first row at the shipped configuration (essay 2,026, docs 1,784–1,809, wikipedia 1,535) is within 15% of the best lever configuration measured for it on each fixture.

### Measured during prompt tuning, outside the extension

These came from the engineer who tuned the prompts, calling the model directly rather than through the panel: default tier, first listed model, lowest effort, one sample each unless noted.

| Change | Before | After | Verdict |
| --- | --- | --- | --- |
| Outline windows, movement targets and one-sentence gists (docs) | one call 16.2 s | 3.5–4.1 s with 5 windows | Adopted |
| The same (Wikipedia) | one call 15.3 s | 3.8 s with 7 windows | Adopted |
| Gist length target | 62 output tokens per movement | 40–45 | Adopted |
| Per-block character cap, 120 to 600 | — | identical boundaries, no latency difference | 300 kept |
| Headings that give only a start block | — | 1.4 output tokens saved per movement | Rejected |
| A long unheaded essay (87 blocks): forced windows | one call: all headings 8.0–8.4 s, all gists 8.7–9.0 s | 3.6 s / 4.2–4.5 s, but only 3 of 7 boundaries reproduced and visibly worse | Rejected |
| The same: two phases (structure first, gists in parallel) | one call as above | 4.1–4.5 s / 6.2–8.3 s, 5–7 of 7 boundaries reproduced | Adopted for windows of 7 or more movements |
| Compact of a 1,047-word movement in parallel parts | whole, 13.0 s | 6.1 s in 4 parts | Adopted |

## What the plan route refuses

Probed while building the client, against the ChatGPT plan route of the Responses API:

| Feature | Result |
| --- | --- |
| `reasoning.effort` set to `none` or `minimal` | HTTP 400 `unsupported_value`, param `reasoning.effort`. The lowest accepted effort is the lowest the model lists. |
| A bare-string `input` | HTTP 400 `Input must be a list`. Input is always sent as a list of items. |
| `prompt_cache_key` | Accepted, but useless: cached input tokens stayed 0 across repeated identical prompts, so prompt caching was rejected as a lever. |
| 8 concurrent streams on one token | All succeed. |

## Rerunning

```
just bench                                   # metrics table (5 runs x 3 fixtures), then the tiers
just bench --only levers                     # every lever; --levers stream,windows for a subset
just bench --only metrics --fixtures essay --runs 2 --json /tmp/bench.json
```

`just bench` builds the extension first. It needs a ChatGPT sign-in (`npm run sign-in` from `apps/extension`), spends the plan's allowance (the default table is roughly 100 model requests: about 2 per essay run, 7 per docs run and 9 per Wikipedia run; every lever together about 300), stops at the first usage-limit error, and exits non-zero when a hard bound from GOAL.md fails: extraction p50 at most 30 ms on the long fixture, stream overhead p50 at most 50 ms, a cached revisit p50 at most 150 ms with no network, and on the long fixture a first row at most half the time of the complete outline.
