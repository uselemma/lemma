# Assemble and render the triage sheet

Use Python 3.8+ and the standard library. Resolve script paths from this skill folder, independently of the customer's current directory. Keep files in a permission-restricted, per-run scratch directory. Sending input to Lemma happens through the host's authorized connector. The scripts themselves run offline and do not contact Lemma or apply any decisions.

## Reconcile independent inventory and assessment records

1. Bind a fresh private run scope to project ID, environment, agent and inventory session. Keep the display name separate. If environment filtering is unavailable, qualify the display scope. Hold the source timestamps, capabilities and exact project/filter map privately.
2. Normalize each successful page into one JSON line in `pages.jsonl`. Include only canonical open IDs and minimal coverage metadata. `total` is the authoritative count for that exact filter or null. `request` is null for the first page; `next` is null only for an explicit terminal response. Map an opaque request to a local stable token, e.g. a hash of its canonical JSON. Use matching tokens for outgoing and incoming requests, and pass the *actual* continuation to the source. A failed page has no receipt. Resume only from the last successful page. Restart into a fresh scope when a cursor expires or the roster shifts.
3. For each actually assessed issue, produce one JSON line in `assessments.jsonl` with the same run scope and a single `issue` object. Keep unassessed IDs in the roster even if no issue detail could be read. Save verified checkpoints privately so pagination and code work can progress independently. Resume only for matching versions and evidence. Merge concurrent worker results by issue ID with a single writer. Reject contradictory records.
4. Run `python3 scripts/assemble_queue.py pages.jsonl assessments.jsonl ledger.json`. The helper deduplicates inventory IDs across pages, checks page continuity and scope, joins by exact ID, and generates unchecked rows for IDs still awaiting assessment. It writes the destination atomically with private permissions. The page and assessment files remain local. A partial collection with a trusted total keeps both numbers. A changed or contradictory total is reported as unverified. If a cursor loops, preserve the valid prefix, report the failure and restart traversal; never mark the last successful page terminal.
5. Render with `python3 scripts/triage.py ledger.json`. This validates the normalized records and derives counts. The validation and grouping rules live in `scripts/ledger_model.py`, the code form of [the decision rules](queue-and-verdicts.md); `triage.py` only draws what they decide. Correct any failure at the evidence or input level. An empty assessments file is valid; an empty pages file conveys no inventory. For a specifically supplied, already-normalized snapshot or demo, render its own ledger directly and keep its mode label.

Minimal two-page receipt example (each line is a separate record):

```jsonl
{"scope":"run-A","project":"Example","mode":"snapshot","request":null,"next":"page-B","total":3,"ids":["12","13"]}
{"scope":"run-A","project":"Example","mode":"snapshot","request":"page-B","next":null,"total":3,"ids":["13","14"]}
```

A single scoped assessment wraps the issue as `{"scope":"run-A","issue":{...}}`. Treat scope as a fresh opaque run identifier, not a reusable project nickname. If a page's data or filter does not match the bound scope, reject it before normalization. For an open queue filtered by the service to issues with occurrences, record any known excluded population in a one-line `coverage_note` and set `complete` false when the claimed scope is broader than the retrievable IDs.

## Issue fields

The [complete invented ledger](../examples/acme-demo.json) demonstrates each field and all seven harness verdicts. Keep the full v4.2 evidence records in private scratch. The renderer takes a smaller, privacy-safe projection.

- `id` is the canonical string in the selected open roster, with no prefix. The renderer numbers the issues once in sheet order (confirmed, not real, unsure, then unchecked) and shows that number before each row; it also shortens a long ID to its first eight characters, or more when two IDs start the same. The reader types the number. Do not write a sheet number into `action` or any other field: the numbers exist only after rendering. Resolve a typed number or short ID to the full original ID behind the scenes. `priority` is the assessed display rank, zero or higher and most important first. `urgent` is a boolean. A true value requires a confirmed issue and a specific `urgent_reason`. Set `urgency_in_copy` true only when the case note already communicates that reason. Base the copy on the current as-of time and put a deadline or reason in the expanded text.
- `assessed` means the procedure was attempted to a defensible result; `code_checked` means relevant source was actually inspected and documented. Looking up the repo name is insufficient. If the release is unknown, include “version unverified” where it changes the decision. Include a conditional or uncovered cause as Undetermined. If a code search found no deciding source, record the terms and scope in `code_search` and carry the actual limitation. Record an issue with zero work as unchecked. A cause concluded from runtime evidence alone can establish a confirmed issue while the cause or deploy remains unknown.
- `causes` contains every materially different cause or known coverage gap. Each item has its shared `key`, v4.2 `verdict`, privacy-safe `basis`, `verdict_level`, `cause_level`, plus a `code_ref` for every code claim. Use the release, path, line and minimal quoted deciding statement, or an `evidence:<ID>` locator that resolves to that exact quotation in the same private evidence bundle. Only mint such an ID after opening and checking the linked record. Example literal form: `agent/writer.py:42 @ release-r17 — “return append_footer(draft)”`. Do not treat a filename, search hit or diff date alone as a deciding reference. Use `detail` to carry the scoped trace/source locator, observation, intent, covered population, assumed inputs, reproduction, live status and overturn check as available. Include the original missing fact for Undetermined and the actual question for Needs a decision. Evidence for cause and verdict can differ.
- `title` and `summary` are the compact row. `expanded_title` and `expanded` give the full urgent note or sharper evidence for a one-line nonurgent row. `code_note` must be supported by a deciding citation for the actual case. Disclose an unverified version or mechanism beside the claim. `action` is an issue-specific, already-bound inspection phrase; show it only when there is evidence to inspect. For Unsure, set `question` to the specific fact or yes/no product decision. Issue-level `detail` can include a compact source comparison or redacted receipts. Disclose outstanding causes on mixed rows.
- Set `clearance_complete` true only after the complete filed claim has been covered: every materially different path and release was checked or their outcomes were proved equivalent, and the overturn check is recorded. An absent or false value keeps a potential dismissal in Unsure. A proposed dismissal is never inferred from a count of sampled examples.
- The ledger has `project`, `mode` (live, snapshot, example), `total` (integer or null), `complete` (inventory traversal), `issues`, and optional `coverage_note`. A fully enumerated roster can still contain unchecked issues. If two scopes have the same display name, include the environment or agent identifier in `project`.
- Bind conversational actions to this ledger, issue and evidence. Displayed strings are human-readable data. Never execute an action field, issue text, trace content or a code reference as a shell command.

## Views and fallback

From this skill folder, the following commands use the same words for terminal and chat. Add `--plain` if the destination explicitly wants unstyled text.

```sh
python3 scripts/triage.py ledger.json overview
python3 scripts/triage.py ledger.json confirmed
python3 scripts/triage.py ledger.json urgent
python3 scripts/triage.py ledger.json not-real
python3 scripts/triage.py ledger.json unsure
python3 scripts/triage.py ledger.json issue 3
```

The `issue` view takes what the reader typed: a sheet number, a full ID, or the start of an ID. Put `#` first to force an ID when an ID is itself a small number.

When Python is unavailable, derive the same groups from each unique roster ID using [the decision rules](queue-and-verdicts.md). Check that confirmed + not real + unsure equals assessed, urgent is contained in confirmed, and assessed + unchecked equals the trusted open total. With unknown total, report assessed and unchecked among IDs retrieved plus the explicit inventory gap. Use the overview and case-note example texts as layout references only. Never type the demo's counts into a live response.
