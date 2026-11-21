import json
import runpy
import subprocess
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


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

    def test_search_shares_five_minutes_and_keeps_candidates_on_timeout(self):
        result = SimpleNamespace(stderr="", stdout=json.dumps({"papers": [{"paper_id": "W1", "title": "Paper"}]}))
        run = Mock(side_effect=[result, subprocess.TimeoutExpired("paper-search", 25)])
        clock = iter([100.0, 100.0, 375.0])
        queries = ["first query", "slow query", "later query"]
        state = {"queries": json.dumps(queries)}
        with patch.object(subprocess, "run", run), patch.dict(common["search"].__globals__, {
            "time": SimpleNamespace(monotonic=lambda: next(clock)),
        }):
            found = common["search"](state, ["paper-search"])
        self.assertEqual([entry["id"] for entry in found["candidates"]], ["W1"])
        self.assertTrue(found["search_timed_out"])
        self.assertEqual(found["failed_queries"], queries[1:])
        self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [300.0, 25.0])
        self.assertEqual(run.call_args_list[0].args[0][-4:], ["-n", "30", "--", "first query"])
        summary = common["save"]({**found, "selected_papers": "[]"})
        self.assertIn("搜索达到 5 分钟时限，共保留 1 篇候选。", summary["output"])

    def test_download_limits_unique_selection_to_thirty(self):
        papers = [{"id": f"W{index}"} for index in range(36)]
        selected = ["W0", "W0", "W999", *[entry["id"] for entry in papers[1:]]]
        state = {"candidates": papers, "selected_papers": json.dumps(selected)}
        self.assertEqual(common["selected_papers"](state), papers[:30])
        self.assertEqual(common["selected_papers"]({**state, "max_papers": 12}), papers[:12])
        self.assertEqual(common["selected_papers"](state, limit=len(papers)), papers)

    def test_public_pdf_fallback_skips_blocked_and_unparseable_copies(self):
        urls = ["https://publisher.example/primary.pdf", "https://repo.example/corrupt.pdf", "https://repo.example/working.pdf"]
        download = Mock(side_effect=[ValueError("HTTP 403"), b"bad", b"readable"])
        inspect = Mock(side_effect=[ValueError("invalid PDF"), None])
        with patch.dict(common["download_open_pdf"].__globals__, {
            "public_pdf_locations": lambda *_: urls,
            "download_pdf": download,
        }):
            result = common["download_open_pdf"]({"id": "W123", "pdf_url": urls[0]}, float("inf"), inspect)
        self.assertEqual(result, (b"readable", urls[-1]))
        self.assertEqual([call.args[0] for call in download.call_args_list], urls)

    def test_long_search_is_sent_first_and_rewritten_once_after_rejection(self):
        original = " AND ".join(["remote embedded hardware laboratories"] * 5)
        rewritten = "remote microcontroller laboratory"
        state = {"queries": json.dumps([original])}
        empty = json.dumps({"papers": [], "errors": {}})
        retry_result = SimpleNamespace(stderr="", stdout=json.dumps({"papers": [{"paper_id": "W1", "title": "Paper"}]}))
        rejection = SimpleNamespace(stderr="ERROR: OpenAlex search failed with status 414\n", stdout=empty)
        run = Mock(side_effect=[rejection, retry_result])
        agent = Mock(return_value={"queries": json.dumps([rewritten])})
        context = SimpleNamespace(agent=agent, request={"runDirectory": "sandbox"})
        node = {"agentId": "codex", "prompt": "rewrite"}
        with patch.object(subprocess, "run", run):
            found = common["search_with_rewrite"](state, context, node, ["paper-search"])
        self.assertEqual([call.args[0][-1] for call in run.call_args_list], [original, rewritten])
        self.assertEqual(agent.call_count, 1)
        self.assertIn("HTTP 414", agent.call_args.args[3]["rejection_reason"])
        self.assertEqual([paper["id"] for paper in found["candidates"]], ["W1"])
        self.assertEqual(found["failed_queries"], [])

        with patch.object(subprocess, "run", return_value=rejection) as repeated:
            found = common["search_with_rewrite"](state, context, node, ["paper-search"])
        self.assertEqual(repeated.call_count, 2)
        self.assertEqual(agent.call_count, 2)
        self.assertEqual(found["failed_queries"], [original])

    def test_rate_limit_and_empty_model_output_allow_a_partial_report(self):
        node = {"agentId": "codex", "prompt": "rewrite"}
        context = SimpleNamespace(agent=Mock(), request={"runDirectory": "sandbox"})
        response = SimpleNamespace(stderr="ERROR: OpenAlex search failed with status 429\n",
                                   stdout=json.dumps({"papers": [], "errors": {}}))
        with patch.object(subprocess, "run", return_value=response) as run:
            found = common["search_with_rewrite"]({"queries": '["remote lab"]'}, context, node, ["paper-search"])
            empty = common["search_with_rewrite"]({"queries": "[]"}, context, node, ["paper-search"])
        self.assertEqual(run.call_count, 1)
        context.agent.assert_not_called()
        self.assertIn("OpenAlex 文献检索未完成", common["save"](found)["output"])
        self.assertIn("模型没有返回可用的检索词", common["save"](empty)["output"])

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
