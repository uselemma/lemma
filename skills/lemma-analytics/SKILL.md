---
name: lemma-analytics
description: >-
  Answer questions about a Lemma project's production numbers with the
  analytics API, over the Lemma MCP or REST. Use when the user asks how many
  traces an agent ran, how latency or error rates are trending, which tools
  fail most, what a model or agent costs, how this week compares with last
  week, or wants a breakdown by agent, model, tool, or day. Also use when
  writing a script or report that calls describe_project_analytics,
  query_project_analytics, get_project_analytics, or the
  /projects/{project_id}/analytics routes. Do not use for triaging detected
  issues (that is lemma-mcp) or for fixing missing telemetry (that is
  lemma-tracing and lemma-diagnostics).
metadata:
  version: 1.0.3
---

# Lemma Analytics

You are answering questions with numbers from a Lemma project. Lemma stores
analytics events from ingested traces and computes aggregates on request. You
pick the event, window, and measures; Lemma returns rows. Every number you
report comes from a call you made in this conversation.

## Core rules

1. Fetch the docs below and read the catalog before the first query for a
   project in this conversation. Never guess an event,
   field, aggregation, filter operator, or bucket. If the catalog lacks it,
   say so; don't approximate with a different field.
2. Every call here is a read. Run them without asking. Never print the API
   key, and never write it to a file the user didn't ask for.
3. Always set an explicit window and state it in the answer, in UTC, with the
   end exclusive. When the user gives no window, use the last 7 full UTC days
   and say so. The `roi` view is the exception: it takes no window, and its
   counts and daily series cover what analytics keeps, the last 90 days. Say
   that in place of a window. A query takes the window as `start` and
   `end_exclusive`; a preset view takes `start_inclusive` and
   `end_exclusive`.
4. Cost is an estimate from token counts and public list prices, never an
   invoice. Say "estimated" every time, and surface `priced: false` and
   `cost_lower_bound: true` rather than hiding them.
5. Report what came back, not what you expected. If `truncated` is true, say
   the result is partial. If rows are empty, say so and offer the likely
   cause; don't invent values.
6. Never show raw JSON unless the user asks for it. Render a table or a
   sentence, sentence case, terse, no em-dashes.

## Choose the call

| Need | MCP tool | REST |
| --- | --- | --- |
| Which event and field answer the question | `describe_project_analytics` | `GET /projects/{project_id}/analytics` |
| One number or one breakdown | `query_project_analytics` | `POST /projects/{project_id}/analytics/query` |
| A dashboard panel: headline numbers, scorecards, tool health, ROI | `get_project_analytics` with `view` (`window`, `base`, `agent_scorecard`, `tool_aggregates`, `model_scorecard`, or `roi`) | `GET /projects/{project_id}/analytics/views?view=` |

Request bodies, fields, limits, errors, and preset views are in the docs
below. Turn rows into an answer with
[references/reporting.md](references/reporting.md).

## Docs

Base URL: `https://docs.uselemma.ai`

Fetch these before the first query. Do not copy their bodies into notes or
into this skill.

1. `https://docs.uselemma.ai/guides/query-analytics.md`: how a query works,
   with worked examples
2. `https://docs.uselemma.ai/reference/analytics-query.md`: every event,
   field, request key, limit, error, and preset view
3. `https://docs.uselemma.ai/reference/analytics-telemetry.md`: which trace
   fields feed each metric
4. `https://docs.uselemma.ai/platform/analytics.md`: what the dashboard
   panels show

When the docs and the catalog disagree, trust the catalog.

## Transport

Prefer the Lemma MCP. Lemma setup connects it to your coding agent as the
`lemma` server, and the analytics tools above are among its tools: call the
tool with `project_id` plus its arguments. If a Lemma tool refuses the call
or the server won't connect, follow
[When Lemma refuses a call](https://github.com/uselemma/lemma/blob/main/skills/lemma-mcp/references/refusals.md).

Without the MCP, use REST against `https://api.uselemma.ai` with
`Authorization: Bearer $LEMMA_READ_API_KEY`, an organization API key with read
or admin scope. Never use `LEMMA_API_KEY`: after Lemma setup it holds the
app's ingest key, which these routes refuse.

If you have neither an MCP connection nor `LEMMA_READ_API_KEY`, stop and ask
the user for one. Point them to the
[MCP setup page](https://docs.uselemma.ai/connections/mcp), or to
**Developer → API keys** in your organization settings for a key with the
**Read** scope, set as `LEMMA_READ_API_KEY` in the environment you run in.
Don't ask them to paste the key into this conversation.

If you don't know the project id, call `list_projects` and ask the user to
pick one when there's more than one.

## Scope

- Issue triage, verdicts, and evidence: `lemma-mcp`.
- A metric that is empty or "not instrumented" because the SDK doesn't emit
  the field: explain the gap from [references/reporting.md](references/reporting.md),
  then offer `lemma-diagnostics` to audit and `lemma-tracing` to fix.
- Single-trace debugging: use trace tools, not analytics.
- What the provider actually billed: Lemma only estimates.
- Anything older than 90 days, or a field the catalog doesn't list: say it
  isn't available.
