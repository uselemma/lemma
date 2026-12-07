# Tags and priorities

The one definition of what goes in square brackets at the start of a finding. The brief, a Slack headline and a ticket title all use it. The verdicts come from [verify.md](verify.md).

## The label

Every finding starts with one tag in square brackets, in two parts: how far the check got, then the verdict. `[Code run · Caught]`, `[Code read · Wrong information]`, `[Traces only · Misread]`.

**The first part is the evidence level for what the person got,** in plain words, so nobody reads the verdict as Lemma's:

| Tag | The procedure's level | Means |
|---|---|---|
| `Code run` | Run | You ran the product's own code on the input from the trace |
| `Code read` | Read | Every step that decides it is quoted from the code |
| `Traces only` | Trace | The traces alone show it. Also used when the repository or the release is missing |
| `Inferred` | Inferred | One step that decides it is assumed. Say which, on an "Assumed:" line under "Where". The procedure does not allow a plain Real or a clearing verdict at this level: if the assumed step could change the verdict, the verdict is `Real if` or `Undetermined`. Before you settle for it, try the procedure's step 5 with a stand-in for the store or service you cannot reach |

**The second part is the verdict:**

| Verdict | Tag | Use it when |
|---|---|---|
| Real | one of the six labels below | The person received a result that breaks a quoted rule |
| Real if | `Real if` | It is real for one value of a fact nobody can see. The next line names the fact and who has it |
| Caught | `Caught` | The flagged step broke a rule and later code corrected it before anything reached the person |
| Trace only | `Trace only` | What the person got is right; the trace leaves it out or misstates it |
| Misread | `Misread` | The trace does not show what Lemma said, or Lemma misread order, time, who, or what a field means |
| As intended | `As intended` | A quoted rule asks for what was observed |
| Needs a decision | `Needs a decision` | What the person got is known and no rule covers it. Ask one yes or no question |
| Undetermined | `Undetermined` | A fact is missing. Name it and who has it |

When the verdict is Real, the second part says what happened to the person, because that tells the reader how fast to move. These six are a working draft; when none fits, write `Real` and say what happened in the headline.

| Rank | Label | Use it when |
|---|---|---|
| 1 | `[Privacy]` | Something private reached a person who should not have it |
| 2 | `[Broken promise]` | The person was told something would happen, and it did not |
| 3 | `[Wrong action]` | The agent did something nobody asked for: sent, changed or cancelled it |
| 4 | `[Wrong information]` | The person was told something untrue or unsupported |
| 5 | `[Could not do it]` | The person asked for something the agent or a tool could not do |
| 6 | `[No one affected]` | A wrong record or a broken format that no person saw |

Rules for using them:

- **When two labels fit, the higher rank wins.**
- **`Real if`, `Needs a decision` and `Undetermined` explain themselves.** Directly under the headline write one line: "Real if:" with the fact and who has it, "Decision:" with the yes or no question, or "Missing:" with the fact and who has it. Leave out the "Priority:" line on an `Undetermined` finding.
- **Causes from one Lemma issue share its writes.** Lemma records a choice on the issue, not on a cause. "Take it on" for any cause marks the whole issue. Dismiss the issue only when every one of its causes is cleared; otherwise say which causes remain and offer Watch for the cleared ones.
- **An overturn check made in part says both parts:** "Checked: every fixed time zone. Not checked: a change of zone between the two." It counts as made when at least one part was checked and the part left over needs access you do not have. A check with no part made does not count, whatever the reason.
- **Say when the trace stops before the result.** When the flagged step is in the middle of a run and no trace shows what the person finally got, the verdict rests on your reading or running of the code after it. Print one line under the headline: "The trace ends before the result. This verdict rests on the code after it, <read or run>." If you only read that code and it uses a database or a service, the verdict is `Real if` or `Undetermined`, never a plain real.
- **A verdict that clears a finding must name what would overturn it.** `Caught`, `Trace only`, `Misread` and `As intended` each carry an "Overturned by:" line from the record, with "checked" or "not checked".
- **The rank feeds the priority.** One `[Privacy]` finding goes above two hundred `[Wrong information]` findings. If the user has told you what matters most for their product (money, safety, a legal promise), their order replaces this one.

## The priority

Every finding starts with your priority in square brackets, before the tag, with Lemma's beside it: `[P1, Lemma P3] [Code read · Broken promise]`. The reader must be able to tell the two apart at the first glance. It is your priority, set after the check, from harm and not from how strong the evidence is: a finding with a weak cause and a serious harm ranks above one with a proven cause and a small harm.

| Priority | Use it when | The reader should |
|---|---|---|
| `[P0]` | It is real, it is happening in the newest code, and it cannot be undone: private data, money, safety, or an action that went to people | act today |
| `[P1]` | It is real and people are affected, but it can be put right | act this week |
| `[P2]` | It is real but no person is harmed yet, or it reached one person once and can be put right. This includes a `Trace only` finding that leaves Lemma unable to judge a whole kind of traffic | plan it |
| `[P3]` | It needs no work: `Misread`, `Caught`, `As intended`, or already fixed in a release Lemma has seen | dismiss or watch |
| `[P?]` | `Undetermined` | supply the missing fact |

- **`Real if` and `Needs a decision` take the priority they would have if the answer went against the product.** They are listed with the real findings, in that order.
- **Never copy Lemma's priority.** Always show it next to yours (`[P2, Lemma P3]`). When the two differ, the "Priority" line under the finding says why in one sentence; when they agree, leave that line out. If Lemma gives no priority, write `Lemma P-`.
- **A priority is a claim.** `[P0]` needs proof that it reached a person: the sent output in the trace, or the code that sends it. Without that, use `[P1]` and say what is missing.
- **Order the brief by your priority.** `[P?]` ranks after `[P1]` and before `[P2]`. Within one priority, follow "Which three" in [triage.md](triage.md).
- These levels are a working draft. If the user gives their own meaning for P0 to P3, use theirs.

## Issue tags

A scheduled run with no disk stores what it established as tags on the Lemma issue ([state.md](state.md) says when). This table is the only list of them. A new verdict, label or level gets its row here in the same change.

| What it records | Shown in the brief as | Issue tag |
|---|---|---|
| Label, when the verdict is real | `Privacy` | `brief:privacy` |
| | `Broken promise` | `brief:broken-promise` |
| | `Wrong action` | `brief:wrong-action` |
| | `Wrong information` | `brief:wrong-information` |
| | `Could not do it` | `brief:could-not-do-it` |
| | `No one affected` | `brief:no-one-affected` |
| Verdict | `Real if` | `brief:real-if` |
| | `Caught` | `brief:caught` |
| | `Trace only` | `brief:trace-only` |
| | `Misread` | `brief:misread` |
| | `As intended` | `brief:as-intended` |
| | `Needs a decision` | `brief:needs-a-decision` |
| | `Undetermined` | `brief:undetermined` |
| Evidence level | `Code run` | `brief:code-run` |
| | `Code read` | `brief:code-read` |
| | `Traces only` | `brief:traces-only` |
| | `Inferred` | `brief:inferred` |
| Your priority | `P0` to `P3` | `brief:p0` to `brief:p3` |
| The user chose to watch | | `brief:watch` |
| The user put it off | | `brief:not-now` |
