Illustrative example · synthetic data

**Lemma Triage / Acme**  
**32 of 32 open issues in Lemma assessed against your Agent**  
10 confirmed (3 urgent) · 10 not real · 12 unsure

**Confirmed · All 10 issues**

**Urgent · 3**

**1. Three promised reminders are missing. First due at 12:00 UTC.** `229`  
Acme promised three people a reminder. None of the three has a scheduled job. There’s still time to send the first one.  
**Code check** · Acme can tell someone “I’ll remind you” before the scheduler accepts the job.  
`show the 3 missing reminders`

**2. Eight intro emails disclosed private details on Monday.** `214`  
One email named the person who had privately asked to move a meeting. Acme’s intro instructions explicitly prohibit sharing or paraphrasing private notes.  
**Code check** · The intro writer receives private notes alongside the details it’s allowed to share.  
`compare a private note with the sent email`

**3. Three introductions were sent twice after retries.** `237`  
For each introduction, the email provider accepted the original send and the retry. Three intended emails produced six accepted sends.  
**Code check** · The retry gets a new send key, so the provider treats it as a separate email.  
`show the send receipts`

**Other confirmed · 7**

4. **Reminder edits show the old time in chat.** Four replies quoted the original time after the scheduler saved the new one. `238`
5. **Accepted intros still show “Awaiting reply.”** Five introductions kept that label after the recipient accepted. `239`
6. **Intro previews lose paragraph breaks.** Three previews merged paragraphs that appeared separately in the sent email. `240`
7. **Moving a meeting removes its agenda.** Four time-only edits produced updated invites with an empty agenda. `241`
8. **The weekly report counts drafts as sent.** Six unsent drafts appeared in Monday’s sent total. `242`
9. **Company names with commas break the CSV export.** In two rows, part of the name landed in the next column. `243`
10. **Rescheduled meetings appear twice in the digest.** Three meetings appeared under both their old and new times. `244`

Type an issue's number for its evidence and code check, or type `preview a fix for 1`.
