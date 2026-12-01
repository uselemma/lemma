# Reporting results

## Shape of the answer

1. Lead with the answer in one sentence, with the number.
2. State the window in UTC with the end exclusive, and any filter, such as
   "Sep 23 to Sep 30 (exclusive), support_agent only".
3. Show the breakdown as a table when there's more than one row. Columns are
   your aliases in plain words, plus any figure you derived.
4. Close with caveats that change how to read the number: truncation,
   estimated cost, unpriced models, lower bounds, small samples, partial
   final bucket.
5. Offer one next step that follows from the result, such as a breakdown,
   a comparison window, or the traces behind a spike. Don't run it unasked.

Example:

> support_agent ran 842 traces from Sep 23 to Sep 30 (exclusive), with a p95
> of 1.9s.
>
> | Day | Traces | p95 |
> | --- | --- | --- |
> | Sep 23 | 120 | 0.8s |
> | ... | ... | ... |
>
> Sep 27 is the outlier at 4.2s p95. Want me to break that day down by tool?

## Numbers

- Durations: fields ending `_ms` are milliseconds. Show seconds with one
  decimal at 1s and above, otherwise milliseconds.
- Rates: compute from counts you queried, show as a percent with one
  decimal, and keep the counts nearby, such as "4.5% (18 of 400)".
- Cost: US dollars, two decimals, or four below $0.01. Prefix the first
  mention with "estimated".
- Changes: absolute and percent, such as "up 120 traces (+14%)". Skip the
  percent when the base is under about 20.
- Never round a count.

## Empty and partial results

| What you see | What to say |
| --- | --- |
| No rows | Nothing matched in the window. Check the filter value and window before concluding there was no traffic |
| `truncated: true` | The list is partial; give the cap and offer to narrow |
| A percentile or avg is null or 0 with few rows | The field is mostly missing in that group. Usually missing telemetry, not zero latency |
| A group named `""` | Rows without that field set, such as traces with no agent name. Label it "unnamed" |
| Cost with `priced: false` | Lemma has no list price for that model; total excludes it |
| `cost_lower_bound: true` | The estimate can be low; give `cost_lower_bound_reasons` |
| The `roi` view's `payload.state` isn't `populated` | The project has no analytics in the last 90 days |

## Missing telemetry

Lemma treats a missing field as "not instrumented" and an explicit `0` as a
real zero. An empty latency, token, or cost figure usually means the SDK
isn't sending that field. The ones analytics depends on:

| Analytics metric | What the SDK must send |
| --- | --- |
| Model and cost | Generation `model` and token `usage` |
| Root latency (`root_duration_ms` on `trace.processed`) | Root span start and end, or a trace duration |
| Error rate | `status: "ERROR"` on the root or tool span |
| Tool breakdowns | Tool spans with a name under the trace |

The right column is the SDK side, not query fields. For field names, use the
catalog.

To confirm, call `get_project_analytics` with `view: "window"` and the
question's `start_inclusive` and `end_exclusive`, then read `payload.coverage`:
a `false` capability, or a low `observed / eligible` ratio for the window,
names the gap.

When a metric is empty for this reason, say which field is missing and offer
`lemma-diagnostics` to confirm it, then `lemma-tracing` to add it. Don't
claim an outage from an empty chart.

## Windows

Compute windows with a tool, not by hand:

```bash
date -u -d '7 days ago 00:00' +%Y-%m-%dT%H:%M:%S.000Z   # start, GNU date
date -u -d 'today 00:00' +%Y-%m-%dT%H:%M:%S.000Z        # end_exclusive
```

On macOS, use `date -u -v-7d -v0H -v0M -v0S +%Y-%m-%dT%H:%M:%S.000Z`.

A window ending "now" has a partial last bucket; say so.

For a range longer than 90 days, split it into adjacent windows within the
limit, run one query per window, then combine:

- `count`, `sum`: add across windows.
- `min`, `max`: take the min or max of the parts.
- `avg`: weight each part by its `count`. Add a `count` measure to every
  part so you can.
- `p50`, `p95`, `p99`, `uniqExact`: can't be combined. Report per window, or
  tell the user the overall figure isn't available over that range.
- Estimated cost: add `estimated_cost_usd`; carry over any `priced: false` or
  `cost_lower_bound: true`.

Analytics keeps 90 days, so the part of a range older than that returns
nothing.

## Going from a number to evidence

Analytics covers 90 days; individual traces are kept for 14. A spike older
than 14 days can't be opened as traces. For a recent spike, offer to pull the
traces in that window and filter (trace tools on the Lemma MCP). For a
recurring failure, offer `lemma-mcp` to check whether Lemma already opened an
issue for it.
