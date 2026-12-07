# The brief's layout

What the user sees, top to bottom. Which findings appear and in what order is decided in [triage.md](triage.md); the tag and priority at the start of each are defined in [labels.md](labels.md).

Write to the terminal, not to a file. Before you write a word of it, read [wording.md](wording.md) and follow it: plain words, the reader's own nouns, who did what, one number in a sentence, "We do not know if" for unknowns. Its grammar rules (no -ing verbs, though a plain adjective such as "missing" is fine; one number in a sentence, the word limits) bind headlines and the lines in the top list; the detail rows under a finding may carry the numbers they need. The same rules apply to everything else a person will read from this run: the sentence in a `dismissal_detail`, a ticket title and its first paragraph, and any message you post to a channel. Never print a full id; use the first 8 characters.

Start with one line that states the span and where the user left off, so they know what the brief covers: "Covers Dec 6 to Dec 11. You last decided something on Dec 6. 2 runs since with no decision." With no run in between: "No run since." On a first run: "First brief. Covers the last 7 days."

## The top of the brief

After the span line, and before any finding in full, print a short list so the user sees everything at once. They should know what needs them, and how much, before they read a single detail.

```
Covers Dec 5 to Dec 15. Last decision Dec 6. 1 run since with no decision.

Needs you (4)
1.  P1  Real if: the assistant told 3 people their refund was sent. We do not know if the refunds went out.
2.  P2  Back: order lookups fail on orders with two parcels. 1 a day when you dismissed it, 6 a day now.
3.  P2  New: the trace for every delivery text leaves out the tracking link. 40 texts.
4.  P3  Stalled: the late-delivery apology sent twice. The ticket has not moved for 9 days.

Not checked yet (1)
•  The assistant quoted a delivery window the carrier did not give. 2 chats.

Does not need you
•  2 decided and unchanged, 1 handled by a teammate, 1 came and went, 1 removed by Lemma.

Side findings (1)
•  A promo code field accepts an expired code. No Lemma issue covers it.

Details for 1 to 3 follow. Answer any line by its number.
```

Rules for this list:

- **"Needs you" holds every finding that needs a decision, all of them.** The limit of three applies to the details below, never to this list. After a long gap this list is the whole backlog on one screen.
- **Same order and same numbers as the details,** as "Which three" in [triage.md](triage.md) sets it.
- **One or two short sentences a line,** the second only for the "shown before" note or the one number: your priority, a state word when there is one, what happened, and the one number that matters. The state words are `New:` (never shown before), `Back:` (changed after a decision) and `Stalled:` (taken on, nothing moved). A finding shown before with no decision says so at the end of its line.
- **No tag on these lines,** only your priority, and "Real if:" in the place of a state word when that is the verdict. The tag is a claim, and it stays on the finding in full, next to what was checked. One exception: when a finding is `Traces only`, say so after the priority, "P2 (traces only)", because that is the unusual case the reader should see at once. A finding past the third has no detail, so add its label and its choices on the line after the three details (see below).
- **"Not checked yet"** lists in-scope issues you did not get to, by Lemma's title in plain words, with no priority. Leave the heading out when there are none.
- **"Side findings"** lists problems you came across that no Lemma issue covers, one line each, with no priority. Give the code location under the findings in full. Leave the heading out when there are none.
- **"Does not need you" is one line of counts:** decided and unchanged, handled by a teammate, came and went, removed by Lemma, and below Lemma's line and not checked. Leave out any count that is zero. It shows the quiet items were looked at.
- **When nothing needs the user, this list is the whole brief:** "Needs you (0)", then the counts, then stop.

After the details of the first three, give each remaining "Needs you" finding one more line with its label and its choices by letter: "4. [P3, Lemma P3] [Code read · Misread] Checked Dec 6, reused. Reply 4a keep it, 4b dismiss, or ask for it in full."

A finding shown on an earlier run and still undecided says so under its headline: "Shown: Dec 6 and Dec 8. No decision yet." If anything about it changed since it was last shown, say what.

For each finding, in this shape and about this length:

```
1. [P2, Lemma P3] [Code read · Trace only] The shop's assistant sent 40 delivery texts
   with a tracking link. The trace for every one ends at "Track it here:" with nothing
   after. Lemma saw this on 2 texts and reported the link as missing.
   From Lemma issue 3f9a12c7. Cause 1 of 1.

   Priority: no customer got a text without its link, but Lemma cannot judge a link
             in any delivery text until the trace keeps it.

   The trace says            "Track it here:" and nothing after
   The code that sends       adds the link after that label
   The code that traces      removes every link before the trace is written
   The sent text itself      not checked: no access to the text provider

   How many: Lemma reported 2. Filter used: agent "delivery_text", Dec 5 to Dec 15,
             40 traces. The code removes links on every one, so the count is 40.
   Where:    [cause: code read] the trace copy has its links removed on purpose
             services/notify/trace_copy.py:88 @ 4c1d09e
             text = LINK.sub("", text)  # keep words, drop links
   Overturned by: a sent text with no link after the label. Not checked.
   Not checked: the text provider's own log.

   Your call:
     a  Take it on. I set it to in progress in Lemma.
     b  Watch. I bring it back when a release changes what the trace keeps.
   Dismiss is not offered: the overturn check was not made.
```

"Where" starts with the evidence level for the cause in square brackets (`[cause: code run]`, `[cause: code read]`, `[cause: traces only]` or `[cause: inferred]`), then holds only the mechanism in one sentence, the code location, and the quoted line. When the cause is inferred, say what is assumed. Under the headline, name the Lemma issue the finding came from and which cause it is when the issue held several. Do not restate the kind there ("the trace is incomplete", "this is a product bug"): the label at the start already says it.

The comparison rows set what the person saw against what the trace, the code and the records say. The four in the example fit that finding only: choose rows that fit yours, two to four of them, and name each in the user's own words. Always keep a row for a source you could not read, written "not checked" with the reason ("no database access"), because an absent row looks like an absent problem. A finding with nothing to compare, such as a ticket that has not moved, has no rows: say what moved and what did not in one or two lines.

If the check turns up something you did not go looking for, do not bury it. It is a side finding: list it at the top of the brief, and after the findings in full give each one line with its code location and what you did and did not check. Offer to check it properly.

**At most four lettered choices under a finding.** Six lines under each of three findings cannot be read in two minutes. Print the choices that fit this finding, the most likely first, and no more than four. "Look deeper" and "Not now" are always available and are not printed under each finding: say so once, after the last finding in full, in one line: "On any finding you can also say: look deeper, or not now (with a date if you like)." "Not now" is a decision to wait. It is different from closing the brief without answering, which leaves the finding undecided.

## Tickets

Word the take-it-on choice from what `get_project_linear_connection` returned, so the user knows what will happen and where before they answer.

| Lemma says | What the brief does |
|---|---|
| Connected, with a default team | Offer two lines: "Take it on. I set it to in progress in Lemma." and "Take it on with a ticket. I also open a ticket in Linear, in <project name> (<workspace name>)." |
| Connected, no default team | The same two lines, and the second ends "I will ask which team." |
| Not connected, or the connection dropped | Offer only "Take it on. I set it to in progress in Lemma." After the findings, one line at the very bottom: "Linear is not connected to this project. Connect it in Lemma's settings and I can open tickets from here." |
| The read failed | Leave tickets out of the choices and say in the closing line that you could not read the Linear connection. |

- **Setting an issue to in progress and opening a ticket are two choices.** Never fold the ticket into "take it on": a ticket lands in a real team's backlog, and some users want to take a finding on without one.
- **Name the destination every time.** Give the workspace and the project by name. The connected workspace may not be the one the user expects.
- **Say the not-connected line once,** after the findings, never under each finding.
- **If the issue already has a ticket** (`get_linear_ticket_link`), say so on the finding and offer to reuse it, not to open another. If the connection has dropped since, the ticket's state is only as fresh as the last sync: give that date and say you do not know if it moved after.

Fit the choices to the finding. The defaults are take it on, take it on with a ticket, dismiss, and watch; drop one that makes no sense and reword one when the facts call for it (for example, when a change already exists upstream, Watch becomes "bring it back when that change is released, and compare before and after").

After the findings, when many issues were left out, list them as counts by label, one line each, so the reader sees the size of what was left out ("[No one affected] 346, mostly saved records with a missing field"). Label those from Lemma's category and a sample of titles, and say they are not checked. They carry no priority of yours, because you did not check them.

Then one closing line for the rest: how many other open issues there are, that nothing in them changed, and the newest release Lemma has seen. If nothing needs the user, say exactly that in one sentence and stop.
