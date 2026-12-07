
# Finding titles

A title is the only part of a finding most people read. They see it in a Slack message or a list of forty issues and decide in two seconds whether to open it.

Write it the way you would tell a colleague in the hallway who does not work on this system: "Two people think they set up a job alert. They will never get one." No one needs a glossary to understand that, and no one needs to open anything to know why it matters.

The reader might be an engineer, a PM, a founder or a support lead. Assume they know their product and their customers, and nothing about tracing, detectors or how the agent is built.

## The plain-words rule

This rule comes first because it is the one writers break without noticing. A title is in plain words when a person outside the team could repeat it to someone else and be understood.

- **Use everyday words.** Short ones. If a twelve-year-old would not know the word, find another.
- **Talk about people and what happened to them.** "People", "customers", or whatever the product calls them. What they asked for, what they were told, what they got.
- **Say what the system did in terms of its effect.** Never name the machinery.
- **One idea per sentence, ten to twelve words a sentence.**

Technical words and what to say instead:

| Instead of | Say |
|---|---|
| flagged, detected, occurrence | "Lemma noticed", or just state what happened |
| confirmed, verified against records | "we checked", "we did not check" |
| trace, span, logged, recorded, instrumented | For a reader who builds the system: keep "the trace". For anyone else: "what the system reported to Lemma", "we have no way to see" |
| stored as sent, status, delivery = none | "our system says it was sent", "nothing will be sent" |
| carrier did not confirm, maybe sent | "we do not know if it arrived" |
| classifier, extraction, pipeline, tool call | name what it is for: "the labels on job listings" |
| fabricated, hallucinated, misrepresentation | "made up", "wrong", "said something untrue" |
| unsupported request | "asked for something the assistant cannot do" |
| regression, recurrence | "is back", "happened again" |
| denominators like "of 48 judged threads" | "6 of 48 conversations" |

**Plain does not mean vague.** Swap a technical word only when the reader does not use it. If the reader built the system, their own words are the plain ones: a developer knows what "the trace" is and has no idea what "the records" are. A vague word that replaces a precise one makes the title worse. When you use a general word such as "records" or "system", say whose and which: "the trace your app sent to Lemma", "the orders table".

Names of files, functions, fields, ids, models and releases never appear in a title. They belong in the evidence below it.

## Grammar rules

These come from ASD-STE100 Simplified Technical English, the standard that aerospace manuals use so that a tired reader, or one whose first language is not English, cannot misread a sentence. Only its grammar is used here, not its word list.

- **Active voice. Name who did it.** "The assistant told 7 customers that a refund was on its way", not "7 customers were told". The reader learns at once that the agent is the one that acted.
- **One word for one thing.** If it is a "refund" in the first sentence, it is a "refund" in the second, never a "repayment". Changed words make the reader think the thing changed.
- **Simple tenses only.** Present ("the assistant gives"), past ("the assistant gave") or future ("they will get"). Not "has been sending", not "is failing".
- **No verbs that end in -ing.** "People who filter by remote", not "people filtering by remote".
- **No more than three nouns in a row.** "The count of new matches", not "new-match count mismatch report".
- **No contractions.** "Cannot", "did not", "it is".
- **One number in a sentence.** A second number goes in the next sentence.
- **Say what is not known with "We do not know if", after the sentence that says what happened.** "We do not know if 5 reminder texts arrived" is plainer than "5 texts may have failed to arrive", and it keeps to simple tenses.

## Before writing, answer five questions

Do this on scratch, not in the output. If you cannot answer one, that is information: either the title says it is unknown, or it stays out. Never guess.

| Question | Where the answer comes from |
|---|---|
| Who did it happen to, in the product's own words? | The agent's context, the conversation |
| What happened to them? | The occurrence rationale and the evidence it cites |
| How many, out of how many of the same kind of thing? | Counts of the things that could have had the problem, not all traffic |
| Did someone check, or did a detector only notice it? | Whether anyone compared it with the application's data, the code, or the person's real experience |
| What does it cost them if nobody acts? | Follows from the other four. If you cannot say, the title says we do not know yet |

## The other rules, and why

**Start with what happened to the person. Put what is not known second.** The first sentence says what the assistant did and to whom. If we do not know whether anyone was hurt, that goes in the next sentence, never the first: a title that opens with "We do not know if" hides the event behind the doubt. Open with "Nothing went wrong" or "No one got a wrong answer" only when that was checked.

**Keep the cause out unless the person can see it.** "It still reads the old fee list" is how it went wrong, and belongs in the evidence. The title stays on what people were told or given.

**When the finding is a wrong value, show both values.** "The assistant said the fee is 35 dollars. It is 25." Nothing explains a wrong number faster than the right one next to it. This is the one case where two numbers sit close together; give each its own sentence.

**Say only what was checked.** If we know, say it flat. If we do not, say "We do not know if" or "We did not check". Claiming harm that turns out false costs trust the first time; claiming safety that turns out false is worse.

**One number, with what it is out of.** "2 of 18 people" sets the scale. "2 people" does not, and "11%" hides that it is two. With a single case say "once" or "in 1 conversation", so nobody reads it as a pattern.

**Make it about this product.** If the title could be pasted onto another company's issue unchanged, it is too general. Name the actual thing: the reminder, the daily email, the refund.

**When the problem is that we cannot see, say so in those words.** "We cannot tell whether the number in the email was right" is the plain form of an instrumentation finding. It matters because a real mistake would go unnoticed.

**Let small things sound small.** "Internal notes run long. No customer sees them." lets the reader skip it. No words like critical, major or urgent; the facts carry the weight.

**No fix in the title, but a brief says what it asks of the reader.** The title says what is wrong and does not prescribe the repair. A brief or Slack headline adds one more line that names the choice in front of the reader, starting "Your call:". Without it the reader knows what happened and has to guess what you want from them. Example: "Your call: fix the trace so Lemma can tell if a job count is wrong, or dismiss it as a false alarm."

**When Lemma got it wrong, say what Lemma did, not that it was wrong.** "Lemma saw this on 2 emails and reported their job count as made up" tells the reader what happened and lets the first sentence show why. "Lemma mistook" is a verdict.

## Shapes

| Where it appears | Shape | Length |
|---|---|---|
| Issue | Who did what to whom, with the number | One or two short sentences, up to 16 words together |
| Insight (one cause behind several issues) | The shared thing that goes wrong and who it touches | One or two short sentences, up to 18 words together |
| Brief, report or Slack headline | Sentence 1: what happened to people (or "Nothing went wrong", if checked). Then the scale or the wrong and right values. Last: what we do not know | Two or three short sentences, up to 26 words together |
| Ticket for engineering | The issue title, unchanged | Same as the issue |

**Start a brief or Slack headline with a label in square brackets that says what happened to the person.** Six, ranked: `[Privacy]` something private reached a person who should not have it; `[Broken promise]` the person was told something would happen and it did not; `[Wrong action]` the agent did something nobody asked for; `[Wrong information]` the person was told something untrue; `[Could not do it]` the agent or a tool could not do what was asked; `[No one affected]` a wrong record or format that no person saw. When the check does not confirm the finding, the tag carries the verdict instead: `Caught` (later code corrected it before it reached the person), `Trace only` (what the person got is right; the trace is wrong or incomplete), `Misread` (Lemma misread the trace), `As intended` (a quoted rule asks for it), `Needs a decision` (no rule covers it), `Undetermined` (a fact is missing) or `Real if` (real for one value of a fact nobody can see). In the brief the tag has two parts, how far the check got and then the label or verdict, as `[Code read · Broken promise]`, `[Code run · Caught]` or `[Traces only · Misread]`, so nobody reads the verdict as Lemma's. The first part is one of `Code run`, `Code read`, `Traces only`, `Inferred`. A `Real if`, `Needs a decision` or `Undetermined` finding adds one line under its headline: "Real if:", "Decision:" or "Missing:". Put your priority in front of the tag with Lemma's beside it, as `[P1, Lemma P3] [Code read · Broken promise]`: `[P0]` real, live and cannot be undone; `[P1]` real and people are affected; `[P2]` real but no person is harmed yet; `[P3]` needs no work; `[P?]` a fact is missing. It is the priority after the check, and it can differ from the priority on the Lemma insight.

Sentence case. No period on a one-sentence title; periods between the two sentences of a headline.

## Examples

Each gives the facts, the detector's title, a version that is accurate but still technical, and the plain version to use.

**We cannot see, and nobody is known to be hurt.** All 34 daily emails told people how many new jobs matched (2 to 30). Our own tracking wrote down 0 for every one. The two we checked did have real matches behind them. Nobody has opened a sent email.
Detector: `Daily alert reports an inaccurate new-match count`
Technical: `Daily-list emails are traced with 0 items, so a wrong match count would go unseen`
Plain (issue): `We cannot tell if the job count in our daily emails is correct`
Plain (headline): `We found no wrong job count. But we cannot check any of the 34 daily emails.`

**People were let down, and we checked.** 18 people asked for a job alert. 2 were told "Alert set. I'll text you new matches", but they have no phone number on file, so nothing will ever be sent.
Detector: `Alert creation confirmation without delivery channel`
Technical: `2 of 18 members were told they would be texted, but delivery = none`
Plain (issue): `The assistant told 2 of 18 people that their job alert is set. They will get nothing`
Plain (headline): `2 people think they have a job alert. They will get nothing, because we have no phone number for them.`

**We do not know yet.** 60 reminder texts went out. 5 may not have arrived, and our system marked them as sent anyway. Nobody has asked those 5 people.
Detector: `Reminder delivery status inconsistent with send result`
Technical: `5 of 60 reminders are stored as sent although the carrier never confirmed`
Plain (issue): `Our system says 5 of 60 reminder texts arrived. We do not know if they did`
Plain (headline): `We promised 5 people a reminder text. Our system says it arrived. We do not know if it did.`

**Nothing broke.** Yesterday 6 of 48 conversations asked for help negotiating a salary. The assistant said it cannot do that. The day before it was 1 of 52.
Detector: `Unsupported request: 12.5%`
Plain (issue): `6 of 48 people asked for help with a salary offer. The assistant does not give it`
Plain (headline): `Nothing went wrong. 6 people asked for help with a salary offer, and the assistant cannot give it.`

**One cause behind several issues.** Job listings get labels for seniority and remote or on-site. 4 listings were labelled wrong. People filter by those labels. Nobody has checked whether anyone's list was affected.
Detector: `Classification output unsupported by source`
Plain (insight): `The assistant puts the wrong remote or seniority label on some job listings, so filters can hide them`
Plain (headline): `The assistant put the wrong label on 4 job listings. People who filter by remote or junior can miss them.`

**Small.** A background step writes notes longer than it should. Nothing uses or shows them.
Detector: `Fact exceeds the required length limit`
Plain: `Internal research notes are too long. No customer sees them`

## Check before you hand it over

Read it aloud as if to someone outside the team.

- Would they understand every word?
- Could they say who it happened to and what happened?
- Is every claim something that was actually seen or checked?
- Is there a number, and does it say out of how many?
- Could it be about a different product? If yes, name the real thing.
- Are any of the words from the "instead of" column still in it?
- Does each sentence say who did it, in a simple tense, with no -ing verb, no contraction and one number?

## What to return

The title. Then one line starting "Based on:" in plain words. Then, only if something is unknown, one line starting "Not known:". Technical detail (field names, ids, revisions) may appear in those two lines, never in the title. When asked for options, give at most three and say which one you would use.

> This file is a copy of `skills/finding-titles/SKILL.md`. Edit that one and copy it here, so the two do not drift.
