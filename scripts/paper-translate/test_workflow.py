import runpy
import threading
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent
recipe = runpy.run_path(str(ROOT / "workflow.py"))
common = runpy.run_path(str(ROOT.parent / "paper-download" / "workflow.py"))


class PaperWorkflowTest(unittest.TestCase):
    def test_five_papers_overlap_and_one_failure_does_not_cancel_the_batch(self):
        barrier = threading.Barrier(5, timeout=5)
        papers = [{"key": str(index), "title": f"paper {index}"} for index in range(5)]

        def translate(_zotero, _common, paper, *_args):
            barrier.wait()
            if paper["key"] == "2":
                raise ValueError("原文缺失")
            return "已翻译"

        state = {"papers": papers, "lookup_errors": []}
        request = {"agents": [{"id": "dsh", "enabled": True, "launch": {"executable": "test"}}]}
        with patch.dict(recipe["batch"].__globals__, {"translate_paper": translate}):
            output = recipe["batch"](state, request, {"Zotero": lambda _: None}, None, [], "")["output"]
        self.assertIn("完成 4 篇，待处理 1 篇", output)
        self.assertIn("原文缺失 · paper 2", output)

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
