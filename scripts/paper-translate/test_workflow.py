import runpy
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent
recipe = runpy.run_path(str(ROOT / "workflow.py"))
common = runpy.run_path(str(ROOT.parent / "paper-download" / "workflow.py"))


class PaperWorkflowTest(unittest.TestCase):
    def test_empty_agent_slot_does_not_invoke_zotero_or_harness(self):
        result = recipe["translate_slot"]({"papers": [{"key": "one"}]}, None, {}, None, [], "", 1)
        self.assertEqual(result, {})

    def test_classification_moves_only_the_matching_project_membership(self):
        class Library:
            def get(self, route):
                assert route == "collections"
                return [
                    {"key": key, "data": {"name": name, "parentCollection": parent}}
                    for key, name, parent in [
                        ("P", "Project", False), ("PENDING", "未处理", "P"),
                        ("DONE", "已处理", "P"), ("OTHER", "Unrelated", False),
                    ]
                ]

            def set_collections(self, key, *, add, remove):
                self.update = (key, add, list(remove))

        library = Library()
        common["classify_processed"](library, {"key": "A", "data": {"collections": ["OTHER", "PENDING"]}})
        self.assertEqual(library.update, ("A", ["DONE"], ["PENDING"]))

    def test_run_rejects_more_than_five_inputs_before_accessing_zotero(self):
        with self.assertRaisesRegex(ValueError, "1–5"):
            recipe["resolve"]({"input": "\n".join(map(str, range(6)))}, {}, None)


if __name__ == "__main__":
    unittest.main()
