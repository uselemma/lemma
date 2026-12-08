#!/usr/bin/env python3
"""The ledger's rules: what a valid ledger is and which group each issue belongs to.

This is the code form of references/queue-and-verdicts.md. The renderer
(triage.py) only draws what these functions decide.
"""

import re
import unicodedata


CLEAR = {"Misread", "Caught", "Trace only", "As intended"}
OPEN = {"Needs a decision", "Undetermined"}
VERDICTS = CLEAR | OPEN | {"Real"}
LEVELS = {"Run", "Read", "Trace", "Inferred"}
GROUPS = {"confirmed": "Confirmed", "not-real": "Not real", "unsure": "Unsure"}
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
