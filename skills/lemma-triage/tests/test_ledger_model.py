"""Table-driven checks of the grouping rules in references/queue-and-verdicts.md."""
import copy
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from ledger_model import LedgerError, cause_group, group, has_citation, validate

CITED = 'agent/writer.py:42 @ release-r17 — “return append_footer(draft)”'


def cause(verdict, level="Read", code_ref=CITED, key="c1"):
    record = {"key": key, "verdict": verdict, "basis": "What was found.",
              "verdict_level": level, "cause_level": level}
    if code_ref:
        record["code_ref"] = code_ref
    return record


def issue(*causes, clearance_complete=None, code_checked=True, assessed=True, urgent=False, **extra):
    record = {"id": "100", "priority": 1, "assessed": assessed, "code_checked": code_checked,
              "urgent": urgent, "title": "A title.", "summary": "A summary.", "causes": list(causes)}
    if clearance_complete is not None:
        record["clearance_complete"] = clearance_complete
    record.update(extra)
    return record


def ledger(*issues):
    return {"project": "Acme", "mode": "example", "complete": True, "total": len(issues), "issues": list(issues)}


class Grouping(unittest.TestCase):
    def test_group_of_an_issue(self):
        cases = [
            ("one real cause confirms", issue(cause("Real")), "confirmed"),
            ("real from the trace alone confirms", issue(cause("Real", "Trace", None), code_checked=False), "confirmed"),
            ("an inferred real cause stays unsure", issue(cause("Real", "Inferred", None), code_checked=False), "unsure"),
            ("real beside a cleared cause still confirms",
             issue(cause("Real"), cause("Misread", key="c2"), clearance_complete=True), "confirmed"),
            ("real beside an open cause still confirms",
             issue(cause("Real"), cause("Undetermined", "Trace", None, key="c2")), "confirmed"),
            ("every clearing verdict, fully covered, is not real",
             issue(*(cause(v, key=v) for v in ("Misread", "Caught", "Trace only", "As intended")),
                   clearance_complete=True), "not-real"),
            ("cleared without full coverage stays unsure", issue(cause("Misread")), "unsure"),
            ("cleared with coverage marked false stays unsure",
             issue(cause("Misread"), clearance_complete=False), "unsure"),
            ("cleared with no citation stays unsure",
             issue(cause("Misread", "Trace", None), clearance_complete=True, code_search="Searched send paths."),
             "unsure"),
            ("cleared without a code check stays unsure",
             issue(cause("Trace only", "Trace", None), clearance_complete=True, code_checked=False), "unsure"),
            ("an inferred clearance stays unsure",
             issue(cause("Caught", "Inferred", None), clearance_complete=True, code_checked=False), "unsure"),
            ("one open cause keeps a cleared issue unsure",
             issue(cause("Misread"), cause("Undetermined", "Trace", None, key="c2"), clearance_complete=True),
             "unsure"),
            ("needs a decision is unsure", issue(cause("Needs a decision", "Trace", None), code_checked=False), "unsure"),
            ("undetermined is unsure", issue(cause("Undetermined", "Trace", None), code_checked=False), "unsure"),
            ("not assessed is unchecked", issue(assessed=False, code_checked=False), "unchecked"),
        ]
        for name, record, expected in cases:
            with self.subTest(name):
                validate(ledger(record))
                self.assertEqual(group(record), expected)

    def test_group_of_a_cause(self):
        checked, unchecked = issue(), issue(code_checked=False)
        cases = [
            (checked, cause("Real"), "confirmed"),
            (checked, cause("Real", "Inferred"), "unsure"),
            (checked, cause("As intended"), "not-real"),
            (checked, cause("As intended", code_ref=None), "unsure"),
            (unchecked, cause("As intended"), "unsure"),
            (checked, cause("Needs a decision"), "unsure"),
        ]
        for record, item, expected in cases:
            with self.subTest(verdict=item["verdict"], level=item["verdict_level"], cited="code_ref" in item):
                self.assertEqual(cause_group(record, item), expected)

    def test_what_counts_as_a_citation(self):
        cases = [
            (CITED, True),
            ('agent/writer.py:42 @ version unverified - "return draft"', True),
            ("evidence:E-17", True),
            ("agent/writer.py:42", False),
            ("agent/writer.py:42 @ unknown — “return draft”", False),
            ("agent/writer.py @ release-r17 — “return draft”", False),
            ("agent/writer.py:42 @ release-r17 — “”", False),
            ("", False),
        ]
        for code_ref, expected in cases:
            with self.subTest(code_ref=code_ref):
                self.assertEqual(has_citation({"code_ref": code_ref}), expected)

    def test_ledgers_the_rules_reject(self):
        urgent_unsure = issue(cause("Undetermined", "Trace", None), code_checked=False,
                              urgent=True, urgent_reason="Deadline at noon.")
        urgent_no_reason = issue(cause("Real"), urgent=True)
        read_without_source = issue(cause("Real", "Read", None))
        cited_but_unchecked = issue(cause("Real", "Trace"), code_checked=False)
        checked_without_trail = issue(cause("Real", "Trace", None))
        assessed_without_cause = issue()
        shared_a = issue(cause("Real", key="shared"))
        shared_b = issue(cause("Misread", key="shared"), id="101")
        duplicate = [issue(cause("Real")), issue(cause("Real"))]
        cases = [
            ("urgent needs a confirmed cause", [urgent_unsure]),
            ("urgent needs a reason", [urgent_no_reason]),
            ("read evidence needs a citation", [read_without_source]),
            ("a citation contradicts code_checked false", [cited_but_unchecked]),
            ("code checked needs a source or a recorded search", [checked_without_trail]),
            ("an assessed issue needs a cause", [assessed_without_cause]),
            ("a shared cause cannot carry two verdicts", [shared_a, shared_b]),
            ("issue IDs are unique", duplicate),
        ]
        for name, issues in cases:
            with self.subTest(name):
                with self.assertRaises(LedgerError):
                    validate(ledger(*copy.deepcopy(issues)))


if __name__ == "__main__":
    unittest.main()
