# What the brief remembers

One model for both ways of running.

- **Lemma is the source of truth.** Issue status, dismissal notes and ticket links say what was decided.
- **`.lemma/brief.json` is a cache** of what Lemma has no field for: what was shown and when, and the verdict records. A run by hand reads and writes it.
- **Issue tags carry that same extra state only when there is no disk to rely on,** which is the scheduled case. A run by hand does not write tags.

## The record file

After every run, write `.lemma/brief.json`. This file is the skill's own record and is the one write outside the scratch folder that the procedure's "write only to your scratch folder" rule does not cover. Create `.lemma/` and add it to `.gitignore` if the user has not said otherwise. Write the file even when the user decided nothing, because the next run needs to know what was already shown and checked. Per finding keep:

- the issue ids, and any earlier ids it was merged from;
- when Lemma first and last saw it;
- every date it was shown in full, every date it had only a one-line mention, and the priority you gave it the first time;
- the decision, if there is one: the choice, who made it, the date, the condition for Watch or the date for Not now, any ticket id, and the facts at that moment (occurrence count, daily count, last seen, newest release);
- the check: the verdict record from [verify.md](verify.md) as written, one per cause, with your priority, the release it was checked at, the newest release Lemma had seen then and the occurrence count then;
- any side findings, each with its code location and whether the user was told.

At the top of the file keep the first day the record covers, and one entry per run with its time in UTC and the user's local date, so two runs on one day are still two runs. **"The last brief" means the newest of those run entries, by its UTC time,** whether or not the user decided anything on that run. With no run entry, there is no last brief, and the first-run window applies. This is the one meaning every file uses. Print dates in the user's time zone only when the user has told you what it is. Otherwise print UTC dates and say "UTC" once in the span line. Never guess the zone from the machine or from commits: a guess moves findings to the wrong day.

Lemma is the source of truth and this file is a cache. A fresh clone, a second laptop or a scheduled job starts without it, so rebuild what you can from Lemma first (issue status, `list_issue_dismissal_notes`, `get_linear_ticket_link`, the `brief:` tags) and only then read the file. A decision a teammate made shows as "handled by a teammate on Dec 6", not as a new finding.

On the next run, for each remembered finding, apply "What to bring back" in [triage.md](triage.md). In short:

- **No decision yet:** raise it again, whatever the gap, and say when it was shown before.
- **Nothing changed since its decision:** do not raise it. Count it in the closing line as carried forward.
- **It changed after the decision, in the way its choice says matters:** bring it back at the top and say what changed since.
- **A newer release is out:** compare the same kind of trace before and after that release, with the same filter you used to count it the first time. Report "holding" or "still happening" with both numbers.
- **The ticket is closed but no newer release has been observed:** report it as waiting to be verified, not as fixed.
- **A Watch condition was met:** raise it and say which condition.

## With no disk: a scheduled run

A scheduled job often starts with an empty disk, so do not rely on `.lemma/brief.json` alone. Rebuild what you can from Lemma on every run: issue status says whether it was taken on or dismissed, `get_linear_ticket_link` says whether a ticket exists and its state, `list_issue_dismissal_notes` holds the reasons. For what Lemma has no field for, use issue tags through `set_issue_tags` (create them with `create_issue_tag` if missing). The tag for each verdict, label, evidence level, priority and waiting state is listed once, in the "Issue tags" table of [labels.md](labels.md): set one of each kind that applies, and remove the ones that no longer do. Setting a tag is a write, so set it only when applying a person's answer. Put the watch condition in the thread reply you post when you record it, and read it back from there.
