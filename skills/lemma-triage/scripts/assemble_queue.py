#!/usr/bin/env python3
"""Join scoped page receipts to verified issue records in a private scratch folder."""
import argparse
import json
import os
import sys
import tempfile
from pathlib import Path


def unique_fields(pairs):
    values = {}
    for name, value in pairs:
        if name in values:
            raise ValueError("Duplicate JSON field")
        values[name] = value
    return values


def read_rows(path):
    with path.open(encoding="utf-8") as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line, object_pairs_hook=unique_fields)
            except ValueError:
                raise ValueError(f"{path.name} line {number}: invalid JSON") from None
            if not isinstance(row, dict):
                raise ValueError(f"{path.name} line {number}: expected an object")
            yield row


def valid_text(value):
    return isinstance(value, str) and bool(value.strip())


def assemble(pages, assessments):
    issue_ids = {}
    totals = set()
    requests = set()
    expected = None
    identity = None
    for page in pages:
        page_identity = (page.get("scope"), page.get("project"), page.get("mode"))
        if not all(valid_text(x) for x in page_identity) or page_identity[2] not in {"live", "snapshot", "example"}:
            raise ValueError("Each page needs a run scope, project name and valid mode")
        if identity is not None and page_identity != identity:
            raise ValueError("Page scope changed. Use separate inventories for separate runs")
        if "request" not in page or "next" not in page:
            raise ValueError("Each page needs explicit request and next keys")
        request, following = page["request"], page["next"]
        if request != expected or (request is not None and not valid_text(request)):
            raise ValueError("Page chain has a gap or a different starting point")
        if request in requests:
            raise ValueError("Repeated page request. Restart the inventory in a new run scope")
        requests.add(request)
        if following is not None and (not valid_text(following) or following in requests):
            raise ValueError("Invalid continuation. Restart the inventory in a new run scope")
        ids = page.get("ids")
        if not isinstance(ids, list) or any(not valid_text(i) or i != i.strip() for i in ids):
            raise ValueError("Each page needs its list of canonical, nonempty issue IDs")
        issue_ids.update(dict.fromkeys(ids))
        if page.get("total") is not None:
            count = page["total"]
            if type(count) is not int or count < 0:
                raise ValueError("A queue total must be a nonnegative integer")
            totals.add(count)
        identity, expected = page_identity, following

    if identity is None:
        raise ValueError("No page receipts. Report unavailable inventory without claiming an empty queue")
    scope, project, mode = identity
    total = next(iter(totals)) if len(totals) == 1 else None
    complete = expected is None
    limitations = []
    if not complete:
        limitations.append("More issue pages remain.")
    if len(totals) > 1 or (total is not None and len(issue_ids) > total):
        complete, total = False, None
        limitations.append("The queue changed during retrieval. Its total is unverified.")
    elif complete and total is not None and total != len(issue_ids):
        complete = False
        limitations.append("The returned IDs do not cover the reported total.")
    if complete and total is None:
        total = len(issue_ids)

    for record in assessments:
        if record.get("scope") != scope:
            raise ValueError("Assessment belongs to a different run scope")
        issue = record.get("issue")
        if not isinstance(issue, dict) or not valid_text(issue.get("id")) or issue["id"] not in issue_ids:
            raise ValueError("Assessment ID is absent from this queue")
        if issue_ids[issue["id"]] is not None:
            raise ValueError("Duplicate assessment. Keep one current record for each issue")
        issue_ids[issue["id"]] = issue
    issues = []
    for issue_id, issue in issue_ids.items():
        if issue is None:
            issue = dict(id=issue_id, priority=2147483647, assessed=False, code_checked=False,
                         causes=[], title="Awaiting assessment", summary="", urgent=False)
        issues.append(issue)
    return dict(project=project, mode=mode, total=total, complete=complete,
                coverage_note=" ".join(limitations), issues=issues)


def save_private(path, data):
    handle = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False)
    try:
        with handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(handle.name, path)
    finally:
        if os.path.exists(handle.name):
            os.unlink(handle.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pages", type=Path, help="One normalized page receipt per line")
    parser.add_argument("assessments", type=Path, help="One scoped assessment per line; may be empty")
    parser.add_argument("output", type=Path, help="Destination ledger in private scratch")
    args = parser.parse_args()
    if args.output.resolve() in {args.pages.resolve(), args.assessments.resolve()}:
        parser.error("Use a separate output file")
    try:
        result = assemble(read_rows(args.pages), read_rows(args.assessments))
        save_private(args.output, result)
    except (ValueError, OSError) as error:
        parser.exit(2, f"Queue assembly failed: {error}\n")


if __name__ == "__main__":
    main()
