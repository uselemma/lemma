# Lemma adapter

The verification procedure in [verify.md](verify.md) names no tool. This file says how to do each of its steps against Lemma.

## Reading the evidence

- An issue and its occurrences: `get_issue`, `list_issue_occurrences`. Each occurrence names the trace, the span and the words Lemma relied on.
- The raw trace: `get_trace`, `query_trace_spans`. Other traces of the same kind: `query_traces`.
- Large results fail or are saved to a file by the client, sometimes well below 100,000 characters. Ask for one occurrence at a time and give a time window. A result your own call saved to a file is yours to read, in slices, wherever the client put it.
- Lemma's `priority` on an issue is a number, 0 the most urgent and 3 the least.
- Scope dates: use `first_seen_at` and `last_seen_at`. `created_at` moves when Lemma regroups issues, so do not use it for scope. It is used in one place only: the "new" rule in [triage.md](triage.md), together with `last_seen_at`. "Marked as back" is `regressed_at`.
- Lemma's title, summary, category, severity and priority are the "detector's claims" of the procedure.

## The code version

- The release a trace ran is the attribute `lemma.release`. It is a commit id: read code with `git show <id>:<path>` and search with `git grep -n <words> <id>`. Never check it out.
- A release with a `+suffix` marks a trace that was sent again later. For those, the trace's listed time is when it was received; the span's own `start_time_ns` is the real time.
- When traces carry no release, look for a hash of the model's instructions in the span attributes and recompute it from the code. A match verifies that part.
- To find later commits to a file: take the release's commit date (`git show -s --format=%cI <id>`) and run `git log --all --since="<that date>" -- <path>`. Git cannot say what is live: a change counts as released only when `list_releases` shows a release that contains it.

## Counting

- Lemma cannot select traces by code line. Use the nearest filter it has: agent name, a span attribute, a text match, a time window. Name the filter you used.
- Lemma's impact number divides by all judged conversations, which usually includes traffic that could never have the problem. Do not repeat it as a rate.
- Lemma's frequency line: `get_issue_frequency_cutoff`.

## Running code

- Export the release to a scratch folder outside the checkout: `git archive <id> <paths> | tar -x -C <scratch>`.
- First-party packages must resolve to the export. Third-party packages may be linked read-only from the checkout's installed modules if the user allows it; ask once.
- A broken link in the checkout's installed modules is a setup problem: link the package from wherever it really is, and count it as setup.
- Never run anything inside the user's checkout, and never run its tests against a live database or service.

## Application records

Only if the user has given a read-only way in. Counts only. Never read, print or store names, contacts or message text. With no such access, name the record that would settle the question under "not checked".
