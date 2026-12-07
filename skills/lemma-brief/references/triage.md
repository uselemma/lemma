# Which findings the brief shows

The rules for sorting what Step 1 loaded: what to bring back, which three to show in full, what wins when two rules claim one issue, and where Lemma's frequency line applies. Tags and priorities are defined in [labels.md](labels.md); what is stored between runs is in [state.md](state.md).

## What to bring back

Keep one record per finding, not one date for the whole project ([state.md](state.md) lists what it holds). Before you sort, bring the record up to date from Lemma, because decisions are also made outside this skill:

- **Follow merges.** Lemma merges and renames issues, and the ids change. For each issue id in the record that `list_issues` no longer returns, call `get_issue`. A merged issue answers `not_found` with `retirement: { status: "merged", merged_into: <id> }`; move the record to that id. If two recorded issues merged into one and their decisions differ, treat the merged issue as changed and say so. A `retirement` with any other status means Lemma removed the issue: drop the record and count it in the closing line.
- **Read decisions made elsewhere.** An issue that is now `dismissed`, `in_progress` or `resolved` in Lemma, or that has a ticket, was decided by someone. Record it as their decision, and do not raise it as new. Lemma gives an assignee id, not a name: write "you" when it is the signed-in user and "a teammate" otherwise.

Then every finding is in one of four piles:

| Pile | Rule | Where it goes |
|---|---|---|
| No decision | Nothing recorded, here or in Lemma | Check it and rank it by your priority |
| Changed after a decision | The facts no longer match what was recorded at the decision, and the rule for that choice (below) says to bring it back | Check it again, rank it by your priority with the rest, and say under its headline that it is back and what changed |
| Decided, unchanged | The facts still match | One closing line, as a count |
| Came and went | First and last seen between the record's first day and today (on a first run, the last 7 days), not seen on the newest release, never decided | One line each: how many, over which days, which release it stopped at |

## Which three

The two piles that need a person, "no decision" and "changed after a decision", are ranked together in one list by your priority. A finding that is back does not jump the order because it is back.

- Within one priority: a finding that is back comes first, then the one that has waited longest without a decision, then the label's rank, then how many people.
- The first three are reported in full.
- Each one after the third still appears in the list at the top of the brief, and gets one line after the details with its label and its choices by letter ("The top of the brief" in [report.md](report.md)). A finding never drops out of sight because three others ranked above it.
- A finding that has had only a one-line mention on two runs in a row moves into the first three on the next run, whatever its priority, so it cannot wait forever.

## The check set

One definition, used by every rule in this file. The check set has four parts. An in-scope issue belongs to the first part it fits, and to that part only, so each issue is checked once:

- **Named:** the user pasted or pointed to a Lemma message, such as a Slack digest, and it names this issue. It is in the check set wherever it sits against the line.
- **At the line:** it is at or above Lemma's frequency line.
- **Rated:** it is below the line and Lemma rates it P2 or higher. Use the `priority` Lemma returns on the issue, as it is. Lemma returns a number: 0 is the most urgent and 3 the least, so 2 is P2. If it returns none, treat the issue as not rated and write `Lemma P-`. Lemma works that number out from how far the issue reaches and how severe its occurrences are, so an issue seen once only gets there when its severity is high. Do not map Lemma's categories to anything, and do not judge severity yourself to decide this: Lemma's number decides it.
- **New:** it is below the line, Lemma created it since the last brief (`created_at`), and Lemma saw it in that time (`last_seen_at`). "The last brief" is defined in [state.md](state.md). On a first run, use the window for both. An issue Lemma made by regrouping older sightings, with nothing seen since the last brief, is not new. At most three new issues are in the check set: the three Lemma rates highest, the newest first among equals. Count the rest.

Everything else below the line is outside the check set. "What to check: walking the check set" below says how to find the line and why the set is drawn this way.

## When two rules claim the same issue

Apply these in order. The first that fits decides.

1. **It has a decision.** It is "decided, unchanged" or "changed after a decision", by the table below. Nothing else applies.
2. **It was shown in full on an earlier run and has no decision.** It stays in "Needs you" until the user decides, whatever else is true of it: below Lemma's line, not seen on the newest release, or quiet for weeks. The check set chooses what a run picks up for the first time; it never takes away a finding the user has already been asked about.
3. **It cannot be checked in this run** (a trace, a tool or a release is missing), and it is in the check set. It goes in "Needs you" as `[P?]`, with choices, and "Not checked:" says what was missing. "Not checked yet" is only for issues you did not get to.
4. **It came and went.** Only for an issue never shown in full. Outside the check set it is not checked. Inside the check set it is checked once, like any other issue in it, so a real cause is never left unread: if the verdict clears it, it gets one came-and-went line with the verdict in a few words on this run, and from the next run it is only counted in "Does not need you"; if not, it moves to "Needs you". It is counted in "Does not need you" and gets its one line after the details. The two-runs rule in "Which three" does not apply to it.
5. **It is outside the check set,** and was never shown in full. A count: "N below Lemma's line, not raised".

For the tie-break by verdict: `Undetermined` ranks first, then `Real if`, then the six what-happened labels in their order, then `Real` with no label, then `Needs a decision`, then `Trace only`, then `Caught`, then `As intended`, then `Misread`.

When a decided finding comes back:

| Choice | Bring it back when |
|---|---|
| Dismissed as a false alarm | Never for happening again; that is expected. Only if the evidence is of a different kind (another surface, another release line) |
| Dismissed as not worth fixing | It grows to 3 times the daily count recorded at the decision. Give both numbers |
| Taken on | It happens on a release that contains the fix; or the ticket closed and no newer release has been seen; or nothing has moved for 7 days. "Moved" means the ticket changed state, a fix was linked, or Lemma saw the issue again. A new release with no linked fix is not movement |
| Watch | The recorded condition is met |
| Not now | The date the user gave has passed. With no date, the next run |

The 3 times and the 7 days are defaults. If the user gives their own, store them in `.lemma/brief.json` and use theirs.

Other cases to handle, each in plain words in the report:

- **A long gap.** The limit of three findings holds whatever the gap. State the span and how many are left out, by label.
- **Its priority changed while nobody looked,** up or down. Show the priority it had when first shown next to today's, with the reason in a few words: "P3 when first shown on Dec 6, P1 now: 40 more people", or "P2 when first shown, P3 now: the check cleared it".
- **Several releases inside the window.** Compare the same kind of trace before and after each release that touched the code involved, not only the newest.
- **Evidence too old to read.** If the traces are gone, write "not rechecked, the traces are no longer kept" and keep the stored result.
- **Some occurrences are on a release you cannot read.** Check the ones you can. Give "Where" for the release you read, and say under "Not checked" which release was missing and how many occurrences ran on it. Use `[P?]` only if the unread part could change the label; otherwise keep the label.
- **The newest release moved and is not in the checkout.** You cannot check again, so the stored result stands with one more line under "Not checked": the release you could not read. Tell the user that fetching the repository lets you finish.
- **A finding that is back because it stalled.** Its choices are not the first-time ones: "Keep it. I ask again in 7 days.", "Open a ticket" when Linear is connected and it has none, "Dismiss", "Look deeper", "Not now". Say "holding" or "still happening" only when a fix is linked; without one, say it has not moved.
- **A later check can weaken an earlier one.** When a check shows how the code treats a kind of value (for example, that it rewrites a model's answer before use), look at every stored check that rests on the same kind of value, and check those again even though their release and count are unchanged.
- **A stored check in an older shape is redone,** and this rule wins over the reuse rule below. If the record holds a check that is not a verdict record from the procedure (older labels, no evidence levels, no "overturned by"), do the check again before the finding is shown in full, and keep the old one under `legacy_check`. A decided, unchanged finding keeps its old check until it comes back.
- **Reuse a check, do not repeat it.** A stored check stands while the newest release and the occurrence count are unchanged. Check again when either moved. Never reuse an `Undetermined` or `Real if` result: check those again on every run until they settle.

## What to check: walking the check set

Lemma sorts issues by how often they happen and draws a line: issues at or above the frequency cutoff are the top of the Issues page, and the rest sit under "less common issues". The dashboard counts only the top. A Slack digest from Lemma can also show a new issue below the line and send the reader here, so the brief must have the issue they came for. Start from the same set, so the brief, the digest and the dashboard talk about the same issues. Call `get_issue_frequency_cutoff` for the line: it returns `cutoff.occurrence_count`, and an issue with at least that many occurrences is at or above the line (`below_cutoff_count` is how many are under it). If it gives nothing, treat an issue with one occurrence as below the line and say you did so.

1. **Walk the check set in the order of its four parts: "Named", then "At the line", then "Rated", then "New".** Finish each part before you start the next. If you run out of room, the unchecked issues of the part you were in, and of any part before it, go under "Not checked yet", and nothing from a later part is reported.
2. **Check nothing outside the check set.**
3. **Say so on the finding.** Under its headline write "Below Lemma's line: seen once." (or the count), so the user knows why it will not be in the dashboard's top list.
4. **Everything else below the line is a count** in "Does not need you": "6 below Lemma's line, not raised". This applies to issues the brief has never shown in full; one it has shown stays in "Needs you" until decided (see "When two rules claim the same issue").

Within the set you check, order by Lemma's category and how many people it could touch; Lemma's priority is one input, not the order. On a project with hundreds of new issues a day, keep to this order and to the cap in the check set's "New" part (at most three new issues); never work down the raw issue list. That cap limits what is checked. It is separate from "Which three", which limits how many findings are shown in full, and it does not cap the "Rated" part. Set your own priority for each as "The priority" in [labels.md](labels.md) describes, and rank them as "Which three" above says. A new issue you did not get to is never dropped and never passed on as a finding: name it under "Not checked yet".

The "Rated" part of the check set uses Lemma's own scoring on purpose, to keep this simple. If the user names what matters most for their product, use theirs.
