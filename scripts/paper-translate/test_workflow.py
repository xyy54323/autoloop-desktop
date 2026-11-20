import runpy
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch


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

    def test_download_returns_only_successful_original_attachment_links(self):
        class Library:
            def write_lock(self):
                return nullcontext()

            def get(self, route):
                if route.endswith("/children"):
                    return [
                        {"key": "TRANSL01", "data": {"title": "中文版", "contentType": "application/pdf", "md5": "ready"}},
                        {"key": "EXISTING", "data": {"title": "全文 PDF", "contentType": "application/pdf", "md5": "ready"}},
                    ]
                return [{"key": "PARENT01", "data": {"extra": "OpenAlex: W1"}}]

            def create(self, route, data):
                return "PARENT02"

            def pdf_attachment(self, *args):
                return "DOWNLOA1"

        def paper(index, url):
            return {"id": f"W{index}", "title": f"Paper {index}", "doi": "", "authors": [], "date": "", "abstract": "", "pdf_url": url}

        state = {"candidates": [paper(1, ""), paper(2, "https://example.org/source.pdf"), paper(3, "")],
                 "selected_papers": '["W1","W2","W3"]', "failed_queries": [], "project": "测试"}
        with patch.dict(common["save"].__globals__, {"Zotero": lambda _: Library(),
                        "project_collections": lambda *_: ("pending", "processed"),
                        "download_pdf": lambda _: b"%PDF"}):
            result = common["save"](state)
        self.assertEqual(result["downloaded_refs"], ["zotero://select/library/items/EXISTING", "zotero://select/library/items/DOWNLOA1"])
        self.assertIn("缺少开放 PDF", result["output"])
        self.assertEqual(common["save"]({**state, "candidates": []})["downloaded_refs"], [])


if __name__ == "__main__":
    unittest.main()
