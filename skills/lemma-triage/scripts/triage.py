#!/usr/bin/env python3
"""Render a redacted issue ledger. Reads one JSON file. Writes only to stdout."""

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path


CLEAR = {"Misread", "Caught", "Trace only", "As intended"}
OPEN = {"Needs a decision", "Undetermined"}
VERDICTS = CLEAR | OPEN | {"Real"}
LEVELS = {"Run", "Read", "Trace", "Inferred"}
GROUPS = {"confirmed": "Confirmed", "not-real": "Not real", "unsure": "Unsure"}
TYPE_A_NUMBER = "Type an issue's number"
EVIDENCE_REF = re.compile(r"evidence:[A-Za-z0-9][A-Za-z0-9._:/-]*")
SOURCE_REF = re.compile(
    r'(?P<path>[^:\r\n]+):[1-9]\d*\s+@\s+(?P<version>version unverified|[A-Za-z0-9][\w./:+-]*)'
    r'\s+(?:—|-)\s+(?:“(?P<curly>.+)”|"(?P<straight>.+)"|`(?P<backtick>.+)`)'
)


class LedgerError(ValueError):
    pass


def require(ok, message):
    if not ok:
        raise LedgerError(message)


def field(record, key, expected):
    require(key in record and type(record[key]) is expected, f"{key} must be {expected.__name__}")
    return record[key]


def string(record, key, optional=False):
    if optional and key not in record:
        return ""
    value = field(record, key, str)
    require(not any(unicodedata.category(ch) in {"Cc", "Cf"} and ch not in "\n\t\r"
                    for ch in value), f"{key} has unsupported control characters")
    require(optional or bool(value.strip()), f"{key} must contain text")
    return value.strip()


def enum(record, key, choices):
    value = field(record, key, str)
    require(value in choices, f"invalid {key}")
    return value


def has_citation(cause):
    value = cause.get("code_ref", "").strip()
    if EVIDENCE_REF.fullmatch(value):
        return True
    match = SOURCE_REF.fullmatch(value)
    if not match or not match["path"].strip():
        return False
    if match["version"].lower() in {"unknown", "unavailable", "none", "n/a", "unverified"}:
        return False
    quote = (match["curly"] or match["straight"] or match["backtick"]).strip()
    return bool(quote)


def cause_group(issue, cause):
    if cause["verdict_level"] == "Inferred":
        return "unsure"
    if cause["verdict"] == "Real":
        return "confirmed"
    if cause["verdict"] in CLEAR and issue["code_checked"] and has_citation(cause):
        return "not-real"
    return "unsure"


def group(issue):
    if not issue["assessed"]:
        return "unchecked"
    groups = {cause_group(issue, cause) for cause in issue["causes"]}
    if "confirmed" in groups:
        return "confirmed"
    return "not-real" if groups == {"not-real"} and issue.get("clearance_complete") is True else "unsure"


def validate(data):
    require(type(data) is dict, "expected one ledger object")
    string(data, "project")
    string(data, "coverage_note", optional=True)
    enum(data, "mode", {"live", "snapshot", "example"})
    complete = field(data, "complete", bool)
    issues = field(data, "issues", list)
    require("total" in data, "total is required; use null if unknown")
    total = data["total"]
    if total is not None:
        require(type(total) is int and total >= len(issues), "total is smaller than inventory or invalid")
        require(not complete or len(issues) == total, "complete inventory disagrees with total")

    ids = set()
    shared = {}
    for issue in issues:
        require(type(issue) is dict, "each issue must be an object")
        issue_id = string(issue, "id")
        require(issue_id == issue["id"] and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]*", issue_id),
                "use the bare stable issue ID")
        require(issue_id not in ids, f"duplicate issue ID {issue_id}")
        ids.add(issue_id)
        require(field(issue, "priority", int) >= 0, f"invalid priority on {issue_id}")
        assessed = field(issue, "assessed", bool)
        code_checked = field(issue, "code_checked", bool)
        causes = field(issue, "causes", list)
        if assessed:
            require(causes, f"assessed issue {issue_id} needs a cause")
            string(issue, "title")
            string(issue, "summary")
        for key in ("title", "summary", "expanded_title", "expanded", "code_note", "action",
                    "urgent_reason", "question", "detail", "code_search"):
            string(issue, key, optional=True)
        for key in ("clearance_complete", "urgency_in_copy"):
            if key in issue:
                field(issue, key, bool)
        keys = set()
        for cause in causes:
            require(type(cause) is dict, f"invalid cause on {issue_id}")
            key = string(cause, "key")
            require(key not in keys, f"duplicate cause on {issue_id}")
            keys.add(key)
            verdict = enum(cause, "verdict", VERDICTS)
            string(cause, "basis")
            citation = string(cause, "code_ref", optional=True)
            string(cause, "detail", optional=True)
            require(code_checked or not has_citation(cause),
                    f"cited source on {issue_id} contradicts code_checked=false")
            for name in ("verdict_level", "cause_level"):
                enum(cause, name, LEVELS)
            if {cause["verdict_level"], cause["cause_level"]} & {"Read", "Run"}:
                require(code_checked and has_citation(cause), f"missing source for code evidence on {issue_id}")
            identity = (verdict, cause["verdict_level"], cause["cause_level"], citation, cause["basis"])
            require(shared.setdefault(key, identity) == identity, f"shared cause {key} has conflicting evidence")
        if issue.get("code_note"):
            require(code_checked and any(has_citation(c) for c in causes),
                    f"missing citation for code note on {issue_id}")
        if assessed and code_checked:
            require(any(has_citation(c) for c in causes) or string(issue, "code_search", optional=True),
                    f"document a source or a code search before counting {issue_id} as code checked")
        urgent = field(issue, "urgent", bool)
        if urgent:
            require(group(issue) == "confirmed" and string(issue, "urgent_reason"),
                    f"urgent issue {issue_id} needs a confirmed cause and a reason")
    return data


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


def overview(page, refs, groups):
    for name, label in GROUPS.items():
        rows = groups[name]
        total = len(rows)
        count = total if total <= 5 else 3
        shown = rows[:count]
        urgent = sum(r["urgent"] for r in rows)
        caption = ""
        rest = total - count
        if total and rest:
            more = f"To see the other {rest}, type {page.typed('show all ' + label.lower())}."
            if name == "confirmed" and urgent == count:
                caption = f"Showing the {count} urgent issues. " + more
            elif name == "confirmed" and urgent > count:
                caption = (f"Showing {count} of {urgent} urgent issues. To see the rest, type "
                           f"{page.typed('show all urgent')} or {page.typed('show all confirmed')}.")
            elif name == "confirmed":
                caption = f"Showing {count} of {total} confirmed issues."
                if urgent:
                    caption += f" {urgent} urgent."
                caption += " " + more
            elif name == "not-real":
                caption = f"Showing {count} of {total} proposed dismissals and what cleared them. " + more
            else:
                caption = f"Showing {count} of {total}, each with the question that would settle it. " + more
        elif total:
            if name == "confirmed" and urgent and urgent == count:
                caption = ("Showing 1 urgent issue." if urgent == 1 else
                           f"Showing all {urgent} urgent issues.")
            elif name == "not-real":
                caption = f"Showing {count} proposed {noun(count, 'dismissal')} and what cleared them."
                if count == 1:
                    caption = "Showing 1 proposed dismissal and what cleared it."
            elif name == "unsure":
                caption = ("Showing the question that would settle this issue." if count == 1 else
                           f"Showing {count} questions that would settle an issue.")
            else:
                caption = f"Showing {'all ' if count > 1 else ''}{count} confirmed {noun(total, 'issue')}."
                if urgent:
                    caption += f" {urgent} urgent."
        heading = page.bold(f"{label} · {total}")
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
