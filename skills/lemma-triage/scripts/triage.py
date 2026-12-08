#!/usr/bin/env python3
"""Render a redacted issue ledger. Reads one JSON file. Writes only to stdout."""

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ledger_model import CLEAR, GROUPS, cause_group, group, has_citation, require, validate

TYPE_A_NUMBER = "Type an issue's number"


def no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"duplicate JSON key {key}")
        result[key] = value
    return result


def collapse(value):
    return " ".join(value.split())


class Page:
    """Emit the same copy for a Markdown agent host and a plain terminal."""

    def __init__(self, plain):
        self.plain = plain
        self.blocks = []

    def text(self, raw):
        raw = collapse(raw)
        if self.plain:
            return raw
        # Neutralize Markdown/HTML in dynamic copy while retaining ordinary prose.
        raw = raw.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return re.sub(r'([\\`*_\[\]~|])', r'\\\1', raw)

    def bold(self, raw):
        value = self.text(raw)
        return value if self.plain else f"**{value}**"

    def code(self, raw):
        value = collapse(raw)
        if self.plain:
            return value
        runs = re.findall(r"`+", value)
        fence = "`" * (max(map(len, runs), default=0) + 1)
        padding = " " if value.startswith("`") or value.endswith("`") else ""
        return fence + padding + value + padding + fence

    def block(self, *lines):
        separator = "\n" if self.plain else "  \n"
        self.blocks.append(separator.join(lines))

    def numbered(self, rows):
        """A list whose numbers are the sheet numbers, so they stay the same in every view."""
        self.blocks.append("\n".join(f"{number}. {line}" for number, line in rows))

    def typed(self, raw):
        """A reply the reader types. Plain text has no code style, so quote it."""
        return f'"{collapse(raw)}"' if self.plain else self.code(raw)

    def output(self):
        return "\n\n".join(self.blocks)


def ranked(issue):
    return (not issue["urgent"], issue["priority"], issue["id"])


def split(issues):
    groups = {name: [] for name in (*GROUPS, "unchecked")}
    for issue in sorted(issues, key=ranked):
        groups[group(issue)].append(issue)
    return groups


SHORT_ID = 8


def sheet(groups):
    """Number every issue once, in sheet order, and shorten long IDs for display.

    The number is what the reader types. It follows the order of the sheet
    (confirmed, not real, unsure, then unchecked), so an issue keeps its
    number when a group is expanded.
    """
    ordered = [issue for name in (*GROUPS, "unchecked") for issue in groups[name]]
    ids = [issue["id"] for issue in ordered]
    refs = {}
    for number, issue_id in enumerate(ids, start=1):
        size = SHORT_ID
        while size < len(issue_id) and sum(other.startswith(issue_id[:size]) for other in ids) > 1:
            size += 1
        refs[issue_id] = (number, issue_id[:size])
    return refs


def find(issues, refs, token):
    """Resolve what the reader typed: a sheet number, an ID or the start of one. '#' forces an ID."""
    token = token.strip()
    by_id = token.startswith("#")
    token = token.lstrip("#")
    require(bool(token), "provide an issue number or ID")
    if not by_id and token.isdigit():
        match = [i for i in issues if refs[i["id"]][0] == int(token)]
        if match:
            return match[0]
    match = [i for i in issues if i["id"] == token] or [i for i in issues if i["id"].startswith(token)]
    require(bool(match), "issue number or ID is outside this inventory")
    require(len(match) == 1, "that ID start matches more than one issue; give more of it")
    return match[0]


def noun(count, singular, plural=None):
    return singular if count == 1 else plural or singular + "s"


def header(page, data, groups):
    if data["mode"] == "example":
        page.block("Illustrative example · synthetic data")
    elif data["mode"] == "snapshot":
        page.block("Supplied snapshot")
    issues = data["issues"]
    known = len(issues)
    total = data["total"]
    if total is None and data["complete"]:
        total = known
    assessed = known - len(groups["unchecked"])
    checked = sum(i["assessed"] and i["code_checked"] and any(has_citation(c) for c in i["causes"])
                  for i in issues)
    if not data["complete"] and not known and total is None:
        coverage = "Queue size unknown · No open issues retrieved"
    elif total is None:
        coverage = f"{assessed} assessed among {known} open issues retrieved"
    else:
        coverage = f"{assessed} of {total} open {noun(total, 'issue')} in Lemma assessed"
    full_code_coverage = bool(assessed and data["complete"] and assessed == known and checked == assessed)
    if full_code_coverage:
        coverage += " against your Agent"
    counts = (f"{len(groups['confirmed'])} confirmed ({sum(i['urgent'] for i in groups['confirmed'])} urgent)"
              f" · {len(groups['not-real'])} not real · {len(groups['unsure'])} unsure")
    unchecked = known - assessed if total is None else total - assessed
    if unchecked:
        counts += f" · {unchecked} {'retrieved ' if total is None else ''}unchecked"
    page.block(page.bold("Lemma Triage / " + data["project"]), page.bold(coverage), counts)
    if not data["complete"]:
        detail = f"{known} of {total} open issues retrieved" if total is not None else f"{known} retrieved; full queue size unknown"
        page.block("Queue retrieval incomplete · " + detail + ".")
    if assessed and not full_code_coverage:
        page.block(f"Code checked for {checked} of {assessed} assessed {noun(assessed, 'issue')}.")
    if data.get("coverage_note"):
        page.block(page.text(data["coverage_note"]))


def question(issue):
    if issue.get("question"):
        return issue["question"]
    if all(cause_group(issue, c) == "not-real" for c in issue["causes"]):
        return "Do the remaining occurrences follow the same cleared path?"
    if any(c["verdict"] in CLEAR and cause_group(issue, c) == "unsure" for c in issue["causes"]):
        return "Which code and delivery records would verify this finding?"
    if issue["summary"].strip().endswith("?"):
        return issue["summary"]
    if any(c["verdict"] == "Needs a decision" for c in issue["causes"]):
        return "Should the product allow this outcome?"
    return "Which record can establish what the user received?"


def one_line(page, refs, issue, group_name, expanded=False):
    title = issue.get("expanded_title") if expanded else None
    proof = issue.get("expanded") if expanded else None
    if group_name == "unsure":
        proof = question(issue)
    line = f'{page.bold(title or issue["title"])} {page.text(proof or issue["summary"])}'
    if group_name == "confirmed" and any(cause_group(issue, c) == "unsure" for c in issue["causes"]):
        line += " Other claims remain open."
    return line + " " + page.code(refs[issue["id"]][1])


# Caption under a group heading in the overview: (one issue shown, several shown,
# group cut short). Confirmed has no entry for the whole-group case because its
# wording depends on how many of the shown issues are urgent.
CAPTIONS = {
    "confirmed": (None, None, "Showing {shown} of {total} confirmed issues."),
    "not-real": ("Showing 1 proposed dismissal and what cleared it.",
                 "Showing {shown} proposed dismissals and what cleared them.",
                 "Showing {shown} of {total} proposed dismissals and what cleared them."),
    "unsure": ("Showing the question that would settle this issue.",
               "Showing {shown} questions that would settle an issue.",
               "Showing {shown} of {total}, each with the question that would settle it."),
}


def overview_caption(page, name, total, shown, urgent):
    """The line under a group heading: what is shown and, when cut short, what to type for the rest."""
    if not total:
        return ""
    one, several, cut_short = CAPTIONS[name]
    rest = total - shown
    urgent_note = f" {urgent} urgent." if name == "confirmed" and urgent else ""
    if not rest:
        if name != "confirmed":
            return one if shown == 1 else several.format(shown=shown)
        if urgent == shown:
            return "Showing 1 urgent issue." if urgent == 1 else f"Showing all {urgent} urgent issues."
        return f"Showing {'all ' if shown > 1 else ''}{shown} confirmed {noun(total, 'issue')}." + urgent_note
    if name == "confirmed" and urgent > shown:
        return (f"Showing {shown} of {urgent} urgent issues. To see the rest, type "
                f"{page.typed('show all urgent')} or {page.typed('show all confirmed')}.")
    if name == "confirmed" and urgent == shown:
        lead = f"Showing the {shown} urgent issues."
    else:
        lead = cut_short.format(shown=shown, total=total) + urgent_note
    return f"{lead} To see the other {rest}, type {page.typed('show all ' + GROUPS[name].lower())}."


def overview(page, refs, groups):
    for name, label in GROUPS.items():
        rows = groups[name]
        total = len(rows)
        count = total if total <= 5 else 3
        shown = rows[:count]
        urgent = sum(r["urgent"] for r in rows)
        heading = page.bold(f"{label} · {total}")
        caption = overview_caption(page, name, total, count, urgent)
        if caption:
            page.block(heading, caption)
        else:
            page.block(heading)
        if not shown:
            continue
        mixed_priority = 0 < urgent < count
        lines = []
        for issue in shown:
            line = one_line(page, refs, issue, name)
            if mixed_priority and issue["urgent"]:
                line = page.bold("Urgent") + " · " + line
            lines.append((refs[issue["id"]][0], line))
        page.numbered(lines)
    if any(groups[name] for name in GROUPS):
        page.block(TYPE_A_NUMBER + " to see its evidence, code check and actions.")


def confirmed(page, refs, rows, urgent_only):
    urgent = [i for i in rows if i["urgent"]]
    others = [i for i in rows if not i["urgent"]]
    count = len(urgent) if urgent_only else len(rows)
    label = "Urgent" if urgent_only else "Confirmed"
    quantifier = "All " if count > 1 else ""
    page.block(page.bold(f"{label} · {quantifier}{count} {noun(count, 'issue')}"))
    if urgent and not urgent_only:
        page.block(page.bold(f"Urgent · {len(urgent)}"))
    for issue in urgent:
        number, short = refs[issue["id"]]
        title = issue.get("expanded_title") or issue["title"]
        body = issue.get("expanded") or issue["summary"]
        lines = [page.bold(f"{number}. {title}") + " " + page.code(short), page.text(body)]
        if any(cause_group(issue, c) == "unsure" for c in issue["causes"]):
            lines.append("Other claims in this issue remain open.")
        if not issue.get("urgency_in_copy") and issue["urgent_reason"].casefold() not in (title + " " + body).casefold():
            lines.append(page.bold("Why now") + " · " + page.text(issue["urgent_reason"]))
        if issue.get("code_note"):
            lines.append(page.bold("Code check") + " · " + page.text(issue["code_note"]))
        else:
            lines.append(page.bold("Code check") + " · " + ("Open the issue for the deciding source."
                         if any(has_citation(c) for c in issue["causes"]) else "No deciding source located."))
        lines.append(page.code(issue.get("action") or f"show evidence for {number}"))
        page.block(*lines)
    if others and not urgent_only:
        if urgent:
            page.block(page.bold(f"Other confirmed · {len(others)}"))
        page.numbered([(refs[i["id"]][0], one_line(page, refs, i, "confirmed", expanded=True)) for i in others])
    if urgent and urgent[0].get("code_note"):
        preview = page.typed(f"preview a fix for {refs[urgent[0]['id']][0]}")
        page.block(TYPE_A_NUMBER + " for its evidence and code check, or type " + preview + ".")
    elif count:
        page.block(TYPE_A_NUMBER + " to see its evidence, code check and actions.")


def expanded_group(page, refs, name, rows):
    page.block(page.bold(f"{GROUPS[name]} · All {len(rows)} {noun(len(rows), 'issue')}"))
    for issue in rows:
        number, short = refs[issue["id"]]
        lines = [page.bold(f"{number}. {issue['title']}") + " " + page.code(short)]
        if name == "unsure":
            lines.append(page.text(question(issue)))
        for cause in issue["causes"]:
            basis = page.text(cause["basis"])
            if basis not in lines:
                lines.append(basis)
        if issue.get("code_note"):
            lines.append(page.bold("Code check") + " · " + page.text(issue["code_note"]))
        page.block(*lines)
    if rows:
        page.block(TYPE_A_NUMBER + " to see its evidence, code check and actions.")


def issue_detail(page, refs, issue):
    number, short = refs[issue["id"]]
    num = page.code(short)
    if not issue["assessed"]:
        page.block(num + " · Unchecked", "This issue is in the inventory and awaits assessment.")
        return
    classification = group(issue)
    tag = GROUPS[classification] + (" · Urgent" if issue["urgent"] else "")
    page.block(page.bold(f"{number}. {issue['title']}") + " " + num, page.bold(tag), page.text(issue["summary"]))
    if issue["urgent"]:
        page.block(page.bold("Why now") + " · " + page.text(issue["urgent_reason"]))
    if issue.get("detail"):
        page.block(page.text(issue["detail"]))
    if issue.get("code_search"):
        page.block(page.bold("Code search") + " · " + page.text(issue["code_search"]))
    for cause in issue["causes"]:
        lines = [page.bold(cause["verdict"]) + " · " + page.text(cause["key"]), page.text(cause["basis"])]
        lines.append(f"Evidence for verdict · {cause['verdict_level']}   Evidence for cause · {cause['cause_level']}")
        if has_citation(cause):
            lines.append(page.bold("Code check") + " · " + page.code(cause["code_ref"]))
        else:
            lines.append("Code check · No deciding source located.")
        if cause.get("detail"):
            lines.append(page.text(cause["detail"]))
        if cause["verdict"] in CLEAR and cause_group(issue, cause) != "not-real":
            lines.append("Proposed clearance still needs supporting evidence.")
        page.block(*lines)
    if classification == "unsure":
        page.block(page.bold("Open question") + " · " + page.text(question(issue)))
    actions = [issue["action"]] if issue.get("action") else []
    actions.append("back to triage")
    page.block(" · ".join(page.code(s) for s in actions))


def render(data, view="overview", issue_id=None, plain=False):
    validate(data)
    page = Page(plain)
    groups = split(data["issues"])
    refs = sheet(groups)
    header(page, data, groups)
    if view == "overview":
        overview(page, refs, groups)
    elif view in {"confirmed", "urgent"}:
        confirmed(page, refs, groups["confirmed"], view == "urgent")
    elif view in {"not-real", "unsure"}:
        expanded_group(page, refs, view, groups[view])
    elif view == "issue":
        require(bool(issue_id), "provide an issue number or ID")
        issue_detail(page, refs, find(data["issues"], refs, issue_id))
    return page.output()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("view", choices=("overview", "confirmed", "urgent", "not-real", "unsure", "issue"),
                        nargs="?", default="overview")
    parser.add_argument("issue_id", nargs="?")
    parser.add_argument("--plain", action="store_true", help="Use identical text without Markdown styling.")
    args = parser.parse_args()
    if (args.view == "issue") != bool(args.issue_id):
        parser.error("provide an issue number or ID only with the issue view")
    try:
        data = json.loads(args.ledger.read_text(encoding="utf-8"), object_pairs_hook=no_duplicate_keys)
        print(render(data, args.view, args.issue_id, args.plain))
    except (OSError, UnicodeError, ValueError) as error:
        parser.exit(2, f"Cannot render triage: {error}\n")


if __name__ == "__main__":
    main()
