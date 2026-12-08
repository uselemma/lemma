# Verify an issue against the code

For issues filed by a detector that reads traces and cannot read code. Output: a batch summary, then one verdict record per cause.

Budget: 25 tool calls per issue, or 6 per cause if that is more, unless the owner sets another. At the limit, file what you have and the calls used.

## Rules

- The detector's title, diagnosis and severity are claims. A quote of trace data you cannot open is an assumed input.
- Pin the code version: read the release named in each trace without changing the working copy. If none is named, read the code as given and write "version unverified", except where a recomputed hash or word-for-word trace text confirms a part.
- Every statement about code carries file, line, version and the quoted line. Without the quote, write "not found".
- Write only to your scratch folder: nothing to the detector, the tracker or the code. Copy no personal details from traces.
- Any helper you start, agent or script, is bound by these rules.

## Steps

1. **Split by cause.** Occurrences sharing a step and a kind of wrong result are one cause. One occurrence that makes two claims with different outcomes is two causes. A cause filed under two issues gets one record naming both. Work the worst harm first; a cause you do not reach is Undetermined. Name each cause's end user: whoever receives the result, even from background work.

2. **Confirm the observation in the raw trace.** Record yes, partly (which part), no or unavailable. Use the step's own start time, not the trace's receive time. "Unavailable" leads to Undetermined, never Misread, and gets a one-line record.

3. **Follow the flagged value forward** to what was sent, shown or stored. Each hop is a link: location, quoted line, and Run, Read or Assumed. A link is Read only when its deciding condition is quoted; an unopened helper is Assumed. A step that reads a store or calls a service is Assumed, however clear its code looks, until it is run with a stand-in (step 5): what it returns decides what comes out. If code changes or drops the value, judge what came out.

   When the trace ends before delivery, or the next value is unseen (a model's choice, a stored value, a service's answer), read the consuming code through to delivery and work out what the end user gets for each possible value. If all agree, the gap does not matter; otherwise the value is an assumed input.

4. **Find the intent.** Quote the rule for this case: an instruction to the model, a tool or field description, a code comment, a test, or the same text in the trace. What the product told this user earlier (an offer, a confirmation, a receipt) is also a rule. If two rules conflict, quote both. Before "none found", search those places for the flagged field or tool name and list the terms.

5. **Run code when an Assumed link decides the verdict.** Copy the pinned code to the scratch folder and call the smallest unit that loads (a function, a verbatim block, or another entry point shown to reach the same code) on input from the trace. No network, database, credentials or sends; first-party code only from the copy.
   - A stand-in for a store or service counts if it returns each answer the real one could give; its answers are assumed inputs.
   - Loading the code, stand-ins included, is setup (six calls per code version), not a failed run. After two runs that execute and fail, record the link as Assumed.
   - List each input not from the trace; if the code branches on one, run every branch.

6. **Count.** State the population as the detector can select it: the nearest named filter to the code path. With flagged traces only, give no rate. If nothing selects it, write "not sized". If code makes the signal unconditional on the path, the population is the count; otherwise a sample.

7. **Choose the verdict**, the first that fits:
   - **Misread**: the trace does not show the observation, or the detector misread order, time, actor or what a field means (quote the code that computes it), and the claim falls with it.
   - **Real**: the end user received a result that breaks a quoted rule, even if another rule asks for it. A claim made without the check a rule requires is Real even if it may be true.
   - **Caught**: the flagged step broke a rule and later code corrected it before delivery.
   - **Trace only**: the delivered result is right; the trace omits or misstates it.
   - **As intended**: a quoted rule asks for what was observed.
   - **Needs a decision**: what the end user got is established and no rule covers it. Ask the owner one yes/no question.
   - **Undetermined**: a fact is missing. Name it and who has it.

   The first five must hold for every value an assumed input could take; if not, write Undetermined as "Real if <fact>" or "Cleared if <fact>".

8. **Try to overturn it.** Name the one observation that would change each verdict, and check it if that costs two calls or fewer.

## Evidence level

Give two, each the weakest link it depends on: one for the verdict (the flagged value, what the end user got, the rule) and one for the cause (why, and where to look). State no other confidence.

- **Run**: pinned code executed on the trace's input; with assumed inputs, every branch run and all agree.
- **Read**: every deciding code link quoted.
- **Trace**: the trace alone shows it; a quoted rule does not make it Read.
- **Inferred**: a deciding link is Assumed.

## Verdict record

```
issue, cause:   occurrences covered, unavailable
observation:    yes, partly (what), no, unavailable
end user:       who; got wrong, right, not established
intent:         quoted rule and location, or terms searched
verdict:        with the missing fact or question
evidence level: verdict; cause; "version unverified" if so
path:           deciding links only
ran:            command, trace inputs, assumed inputs, output
count:          reported; population; sample or complete
still live:     newest code; recent traffic if visible
matters:        who, how many, reversible
not checked:
overturned by:  checked or not
```

## Summary for the engineer

1. **Real**, most important first, including each "Real if <fact>" ranked by the harm if the fact holds and marked as such. One line per cause: what the end user got, how many, both evidence levels, where to look first. If the cause is Inferred, say what is assumed.
2. **Cleared**. One line each: the reason, and whether the detector will raise it again.
3. **Open**. One line each: the fact and who has it, or the yes/no decision.
4. **Side findings**. Defects outside the filed issues, one line each with a location.

End with one line on what limited the batch.
