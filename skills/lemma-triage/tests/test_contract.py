"""Offline acceptance checks for the published views and their evidence boundaries."""
import copy
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from assemble_queue import assemble
from triage import render


def page(ids, cursor=None, following=None, total=32):
    return {"scope": "fixture", "project": "Acme", "mode": "example",
            "request": cursor, "next": following, "total": total, "ids": ids}


class TriageContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.demo = json.loads((ROOT / "examples" / "acme-demo.json").read_text(encoding="utf-8"))

    def test_locked_views(self):
        for view in ("overview", "confirmed"):
            with self.subTest(view=view):
                reference = (ROOT / "examples" / (view + ".md")).read_text(encoding="utf-8")
                self.assertEqual(render(self.demo, view) + "\n", reference)

    def test_pages_join_to_all_32_issues(self):
        issues = self.demo["issues"]
        ids = [issue["id"] for issue in issues]
        pages = [page(ids[:16], following="page2"), page(ids[14:], cursor="page2")]
        assessments = [{"scope": "fixture", "issue": issue} for issue in reversed(issues)]
        joined = assemble(pages, assessments)
        self.assertEqual(render(joined), render(self.demo))
        self.assertEqual(render(joined, "confirmed", plain=True), render(self.demo, "confirmed", plain=True))

    def test_partial_queue_counts_unseen_and_unassessed(self):
        issues = self.demo["issues"][:2]
        data = assemble([page([i["id"] for i in issues], following="page2")],
                        [{"scope": "fixture", "issue": issues[0]}])
        text = render(data, plain=True)
        self.assertIn("1 of 32 open issues", text)
        self.assertIn("31 unchecked", text)
        self.assertIn("2 of 32 open issues retrieved", text)

    def test_clearing_requires_complete_scope(self):
        data = copy.deepcopy(self.demo)
        issue = next(x for x in data["issues"] if x["id"] == "181")
        issue.pop("clearance_complete")
        self.assertIn("9 not real · 13 unsure", render(data, plain=True))
        self.assertIn(" 181\n", render(data, "unsure", plain=True))

    def test_conditional_outcome_remains_unsure(self):
        data = copy.deepcopy(self.demo)
        issue = next(x for x in data["issues"] if x["id"] == "237")
        issue["urgent"] = False
        issue["causes"][0].update(verdict="Undetermined", verdict_level="Inferred")
        issue["question"] = "Did the provider accept the original send?"
        self.assertIn("9 confirmed (2 urgent) · 10 not real · 13 unsure", render(data))
        self.assertNotIn("`237`", render(data, "confirmed"))

    def test_sheet_numbers_stay_the_same_in_every_view(self):
        overview = render(self.demo, plain=True)
        self.assertIn("21. Possible duplicate email.", overview)
        self.assertIn("21. Possible duplicate email. 219", render(self.demo, "unsure", plain=True))
        self.assertIn('To see the other 9, type "show all unsure".', overview)
        self.assertNotIn("show all 12 unsure", overview)
        by_number = render(self.demo, "issue", "21")
        self.assertEqual(by_number, render(self.demo, "issue", "219"))
        self.assertEqual(by_number, render(self.demo, "issue", "#219"))

    def test_long_ids_are_shortened_until_unique(self):
        data = copy.deepcopy(self.demo)
        first, second = data["issues"][0], data["issues"][1]
        first["id"] = "bd9e0594-68e8-56f9-a06f-1576e205dd62"
        second["id"] = "bd9e0594-7777-56f9-a06f-1576e205dd62"
        text = render(data, "confirmed")
        self.assertIn("`bd9e0594-6`", text)
        self.assertIn("`bd9e0594-7`", text)
        self.assertNotIn("1576e205dd62", text)
        self.assertEqual(render(data, "issue", "bd9e0594-6"), render(data, "issue", first["id"]))
        with self.assertRaises(ValueError):
            render(data, "issue", "bd9e0594")

    def test_wrong_run_cannot_supply_an_assessment(self):
        issue = self.demo["issues"][0]
        with self.assertRaises(ValueError):
            assemble([page([issue["id"]])], [{"scope": "different-run", "issue": issue}])


if __name__ == "__main__":
    unittest.main()
