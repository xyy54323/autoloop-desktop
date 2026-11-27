import json
import runpy
import subprocess
import unittest
from contextlib import nullcontext
from contextvars import ContextVar
from datetime import date
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event, Lock
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parent
recipe = runpy.run_path(str(ROOT / "workflow.py"))
common = runpy.run_path(str(ROOT.parent / "paper-download" / "workflow.py"))
workspace = runpy.run_path(str(ROOT.parent / "paper-research" / "export.py"))


class PaperWorkflowTest(unittest.TestCase):
    def test_workspace_search_sends_the_same_date_window_and_checks_results(self):
        window = common["workspace_publication_range"]({}, date(2024, 2, 29))
        self.assertEqual(window, {"start": "2021-02-28", "end": "2024-02-29"})
        works = [{"id": f"https://openalex.org/W{index}", "title": f"Paper {index}", "publication_date": published}
                 for index, published in enumerate(("2021-02-27", "2021-02-28", "2024-02-29", "2024-03-01", None))]
        node = {"agentId": "codex", "prompt": ""}
        context = SimpleNamespace(agent=Mock(), request={"runDirectory": "sandbox"})
        def request_json(request, **kwargs):
            host = urlsplit(request.full_url).hostname
            payload = {
                "api.semanticscholar.org": {"total": 0},
                "dblp.org": {"result": {"hits": {}}},
                "api.openalex.org": {"results": works},
            }[host]
            return BytesIO(json.dumps(payload).encode())

        request = Mock(side_effect=request_json)
        with patch.dict(common["search_json"].__globals__, {"urlopen": request}):
            for term in ("first", "reserve"):
                state = {"queries": json.dumps([term]), "publication_range": window}
                found = common["search_workspace_papers"](state, context, node, ["unused"])
                self.assertEqual([row["id"] for row in found["candidates"]], ["W1", "W2"])
                self.assertEqual(found["publication_range"], window)
        for call in request.call_args_list:
            url = urlsplit(call.args[0].full_url)
            parameters = parse_qs(url.query)
            if url.hostname == "api.semanticscholar.org":
                self.assertEqual(parameters["publicationDateOrYear"], ["2021-02-28:2024-02-29"])
            elif url.hostname == "api.openalex.org":
                self.assertEqual(parameters["filter"], ["from_publication_date:2021-02-28,to_publication_date:2024-02-29"])

    def test_english_search_reports_failure_and_uses_first_index_with_in_range_papers(self):
        def request_json(request, **kwargs):
            host = urlsplit(request.full_url).hostname
            if host == "api.semanticscholar.org":
                raise HTTPError(request.full_url, 429, "rate limit", {}, None)
            payload = {"result": {"hits": {"hit": [
                {"info": {"key": "conf/lab/too-old", "title": "Old method", "year": "2022"}},
                {"info": {"key": "conf/lab/uncertain", "title": "Boundary year", "year": "2023"}},
                {"info": {"key": "conf/lab/method", "title": "Embedded Linux Driver Lab",
                          "authors": {"author": {"text": "Li Wei"}}, "year": "2024"}},
            ]}}}
            return BytesIO(json.dumps(payload).encode())
        window = {"start": "2023-11-22", "end": "2026-11-22"}
        request = Mock(side_effect=request_json)
        with patch.dict(common["search_json"].__globals__, {"urlopen": request}):
            found = common["search"]({"queries": '["embedded linux drivers"]', "publication_range": window}, [])
        paper, = found["candidates"]
        self.assertRegex(paper["id"], r"^P[0-9a-f]{24}$")
        self.assertEqual(paper["date"], "2024")
        self.assertEqual(common["source_url"](paper), "https://dblp.org/rec/conf/lab/method")
        self.assertEqual(found["failed_queries"], [])
        self.assertEqual(found["search_attempts"][0]["sources"], [
            {"source": "Semantic Scholar", "status": "error", "reason": "HTTP 429"},
            {"source": "DBLP", "status": "ok", "count": 1},
        ])
        self.assertEqual(request.call_count, 2)

    def test_chinese_search_merges_provider_results_and_preserves_approved_query(self):
        term = "嵌入式 实验室"
        window = {"start": "2023-11-22", "end": "2026-11-22"}
        urls = []
        def request_json(request, **kwargs):
            url = urlsplit(request.full_url)
            urls.append(url.hostname)
            params = parse_qs(url.query)
            if url.hostname == "datacenter.aminer.cn":
                self.assertEqual(params["title"], [term])
                payload = {"code": 200, "data": [{"id": "a1", "title_zh": "嵌入式实验室", "doi": "10.1234/lab", "year": 2024}]}
            elif url.hostname == "api.openalex.org":
                self.assertEqual(params["search"], [term])
                self.assertTrue(params["filter"][0].endswith(",language:zh"))
                payload = {"results": [{"id": "https://openalex.org/W9", "title": "嵌入式实验室",
                                        "doi": "https://doi.org/10.1234/LAB", "publication_date": "2024-05-05",
                                        "best_oa_location": {"pdf_url": "https://example.org/lab.pdf"}}]}
            elif url.hostname == "api.crossref.org":
                self.assertEqual(params["query.bibliographic"], [term])
                self.assertEqual(params["filter"], ["from-pub-date:2023-11-22,until-pub-date:2026-11-22"])
                payload = {"message": {"items": [{"DOI": "10.1234/driver", "title": ["Embedded drivers"],
                                                   "original-title": ["嵌入式驱动"], "published": {"date-parts": [[2024, 7]]}}]}}
            else:
                self.assertEqual(params["query"], [term])
                self.assertEqual(params["limit"], ["1"])
                payload = {"total": 1, "data": [{"paperId": "1", "title": "Driver lab", "year": 2024}]}
            return BytesIO(json.dumps(payload).encode())
        with patch.dict(common["search_json"].__globals__, {"urlopen": request_json}), patch.dict("os.environ", {"AMINER_API_KEY": "test-key"}):
            found = common["search"]({"reviewed_search": {"queries": [{"query": term}]}, "max_papers": 3, "publication_range": window}, [])
        self.assertEqual(urls, ["datacenter.aminer.cn", "api.openalex.org", "api.crossref.org", "api.semanticscholar.org"])
        self.assertEqual([paper["title"] for paper in found["candidates"]], ["嵌入式实验室", "嵌入式驱动", "Driver lab"])
        self.assertEqual(found["candidates"][0]["openalex_id"], "W9")
        self.assertEqual(found["candidates"][0]["pdf_url"], "https://example.org/lab.pdf")
        self.assertEqual(found["candidates"][0]["date"], "2024-05-05")
        self.assertEqual(found["candidates"][1]["date"], "2024-07")

    def test_chinese_search_retries_unrestricted_openalex_only_when_empty(self):
        record = common["candidate"]("openalex", "W50", "Remote lab", [], "", "2024")
        with patch.dict(common["search_sources"].__globals__, {"openalex_papers": Mock(side_effect=[[], [record]]),
                        "crossref_papers": Mock(return_value=[]), "semantic_scholar_papers": Mock(return_value=[])}), \
                        patch.dict("os.environ", {"AMINER_API_KEY": ""}):
            found = common["search"]({"queries": '["远程实验室"]'}, [])
        self.assertEqual(found["candidates"], [record])
        self.assertEqual([row["status"] for row in found["search_attempts"][0]["sources"]], ["empty", "empty", "empty", "ok"])

    def test_crossref_is_the_last_english_index_and_can_resolve_a_pdf_by_doi(self):
        doi = "10.1234/paper"
        link = "https://example.org/paper.pdf"
        payloads = [
            {"total": 0}, {"result": {"hits": {}}}, {"results": []},
            {"message": {"items": [{"DOI": doi, "title": ["Remote lab"], "published": {"date-parts": [[2024, 5, 1]]}}]}},
            {"doi": f"https://doi.org/{doi}", "locations": [{"is_oa": True, "pdf_url": link}]},
        ]
        fetch = Mock(side_effect=[BytesIO(json.dumps(payload).encode()) for payload in payloads])
        download = Mock(return_value=b"%PDF")
        with patch.dict(common["search_json"].__globals__, {"urlopen": fetch, "download_pdf": download}):
            result = common["search"]({"queries": '["remote lab"]'}, [])
            paper, = result["candidates"]
            content, source = common["download_open_pdf"](paper, float("inf"), lambda _: None)
        self.assertEqual([entry["status"] for entry in result["search_attempts"][0]["sources"]], ["empty", "empty", "empty", "ok"])
        self.assertEqual(paper["source"], "Crossref")
        self.assertEqual((content, source), (b"%PDF", link))
        self.assertIn(f"/works/https://doi.org/{doi}?", fetch.call_args.args[0].full_url)

    def test_local_queue_refills_before_slow_papers_finish_and_skips_archived_versions(self):
        with TemporaryDirectory() as folder:
            directory = Path(folder)
            cwd = directory / "project"
            run = directory / "run"
            run.mkdir()
            previous = cwd / "文献研究" / "previous" / "论文" / "p0"
            previous.mkdir(parents=True)
            pdf = b"%PDF-1.7\n%%EOF\n"
            (previous / "原文.pdf").write_bytes(pdf)
            (previous / "中文版.pdf").write_bytes(pdf)
            (previous / "中英对照版.pdf").write_bytes(b"partial")
            (previous / "文献信息.json").write_text('{"title": "Prior Paper", "doi": "10.1/example"}', encoding="utf-8")
            inputs = [str(previous / "原文.pdf")]
            for index in range(1, 7):
                source = cwd / f"{index}.pdf"
                source.write_bytes(pdf)
                inputs.append(str(source))
            complete = previous.with_name("complete")
            complete.mkdir()
            for name in ("原文.pdf", "中文版.pdf", "中英对照版.pdf"):
                (complete / name).write_bytes(pdf)
            inputs.append(str(complete / "原文.pdf"))
            inputs.append(inputs[0])
            current_node = ContextVar("node")
            current_node.set("translate_queue")
            context = SimpleNamespace(request={"cwd": str(cwd), "runDirectory": str(run), "session": "new"})
            state = workspace["resolve_local"]({"input": "\n".join(inputs)}, context, directory / "default")
            self.assertEqual(len(state["papers"]), 8)
            self.assertEqual(state["papers"][0]["title"], "Prior Paper")
            self.assertTrue(state["papers"][-1]["already_archived"])
            self.assertEqual(Path(state["papers"][-1]["path"]), complete / "原文.pdf")
            self.assertEqual(len(list((cwd / "文献研究" / "new" / "论文").iterdir())), 7)
            papers = {item["key"]: (i, Path(item["path"])) for i, item in enumerate(state["papers"])}
            first_five, sixth_started, lock = Barrier(5), Event(), Lock()
            active = set()
            processed = {}

            def translate(source, scratch, ctx, command, bridge, missing, *, paper_key):
                self.assertIs(ctx, context)
                self.assertEqual(current_node.get(), "translate_queue")
                index, _ = papers[paper_key]
                with lock:
                    active.add(index)
                    self.assertLessEqual(len(active), 5)
                    processed[index] = set(missing)
                try:
                    if index < 5:
                        first_five.wait(10)
                    if index < 4:
                        self.assertTrue(sixth_started.wait(10), "A free worker must take the next paper")
                    if index == 5:
                        fast = Path(state["papers"][4]["path"])
                        self.assertTrue(fast.with_name("中文版.pdf").is_file())
                        self.assertTrue(fast.with_name("中英对照版.pdf").is_file())
                        sixth_started.set()
                        raise RuntimeError("模拟片段翻译失败")
                    scratch.mkdir(exist_ok=True)
                    outputs = {mode: scratch / f"{mode}.pdf" for mode in missing}
                    for file in outputs.values():
                        file.write_bytes(pdf)
                    return {mode: str(file) for mode, file in outputs.items()}
                finally:
                    with lock:
                        active.remove(index)

            translator = {"CONCURRENCY": 5, "translate_fragments": translate}
            result = workspace["translate_local_queue"](state, context, translator, [], "")
            self.assertIn("已保存双版本 7 篇", result["output"])
            self.assertIn("模拟片段翻译失败", result["output"])
            self.assertEqual(processed[0], {"dual"})
            self.assertEqual(set(processed), set(range(7)))
            self.assertEqual((previous / "中英对照版.pdf").read_bytes(), b"partial")
            archived = Path(state["papers"][0]["path"]).with_name("中文版.pdf")
            saved_stamp = archived.stat().st_mtime_ns
            resumed = workspace["resolve_local"]({"input": "\n".join(inputs)}, context, directory / "default")
            retry = Mock(return_value={"mono": archived, "dual": archived})
            retry_result = workspace["translate_local_queue"](resumed, context, {**translator, "translate_fragments": retry}, [], "")
            self.assertIn("已保存双版本 8 篇", retry_result["output"])
            self.assertEqual(retry.call_count, 1)
            self.assertEqual(retry.call_args.kwargs["paper_key"], state["papers"][5]["key"])
            self.assertEqual(archived.stat().st_mtime_ns, saved_stamp)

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

    def test_run_accepts_up_to_forty_inputs_and_rejects_more_before_accessing_zotero(self):
        self.assertEqual((recipe["CONCURRENCY"], recipe["MAX_PAPERS"]), (8, 40))
        with self.assertRaisesRegex(ValueError, "1–40"):
            recipe["resolve"]({"input": "\n".join(map(str, range(41)))}, {}, None)

    def test_search_shares_five_minutes_and_keeps_candidates_on_timeout(self):
        paper = common["candidate"]("openalex", "W1", "Paper", [], "", "2024")
        fetch = Mock(side_effect=[[paper], subprocess.TimeoutExpired("paper-search", 25)])
        clock = iter([100.0, 100.0, 100.0, 375.0])
        queries = ["first query", "slow query", "later query"]
        state = {"queries": json.dumps(queries)}
        with patch.dict(common["search"].__globals__, {"search_sources": fetch,
            "time": SimpleNamespace(monotonic=lambda: next(clock)),
        }):
            found = common["search"](state, ["paper-search"])
        self.assertEqual([entry["id"] for entry in found["candidates"]], ["W1"])
        self.assertTrue(found["search_timed_out"])
        self.assertEqual(found["failed_queries"], queries[1:])
        self.assertEqual([call.args[:3] for call in fetch.call_args_list], [("first query", 30, 400.0), ("slow query", 30, 400.0)])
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
        paper = common["candidate"]("openalex", "W1", "Paper", [], "", "2024")
        rejection = common["QueryRejected"]("HTTP 414")
        fetch = Mock(side_effect=[rejection, [paper]])
        agent = Mock(return_value={"queries": json.dumps([rewritten])})
        context = SimpleNamespace(agent=agent, request={"runDirectory": "sandbox"})
        node = {"agentId": "codex", "prompt": "rewrite"}
        with patch.dict(common["search"].__globals__, {"search_sources": fetch}):
            found = common["search_with_rewrite"](state, context, node, ["paper-search"])
        self.assertEqual([call.args[0] for call in fetch.call_args_list], [original, rewritten])
        self.assertEqual(agent.call_count, 1)
        self.assertIn("HTTP 414", agent.call_args.args[3]["rejection_reason"])
        self.assertEqual([paper["id"] for paper in found["candidates"]], ["W1"])
        self.assertEqual(found["failed_queries"], [])

        repeated = Mock(side_effect=rejection)
        with patch.dict(common["search"].__globals__, {"search_sources": repeated}):
            found = common["search_with_rewrite"](state, context, node, ["paper-search"])
        self.assertEqual(repeated.call_count, 2)
        self.assertEqual(agent.call_count, 2)
        self.assertEqual(found["failed_queries"], [original])

    def test_rate_limit_and_empty_model_output_allow_a_partial_report(self):
        node = {"agentId": "codex", "prompt": "rewrite"}
        context = SimpleNamespace(agent=Mock(), request={"runDirectory": "sandbox"})
        request = Mock(side_effect=HTTPError("", 429, "rate limit", {}, None))
        with patch.dict(common["search_json"].__globals__, {"urlopen": request}):
            found = common["search_with_rewrite"]({"queries": '["remote lab"]'}, context, node, ["paper-search"])
            empty = common["search_with_rewrite"]({"queries": "[]"}, context, node, ["paper-search"])
        self.assertEqual(request.call_count, 4)
        context.agent.assert_not_called()
        self.assertIn("文献检索未完成", common["save"](found)["output"])
        self.assertIn("Crossref 请求失败（HTTP 429）", common["save"](found)["output"])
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
                        "download_pdf": lambda *_: b"%PDF",
                        "public_pdf_locations": lambda *_: []}):
            result = common["save"](state)
        self.assertEqual(result["downloaded_refs"], ["zotero://select/library/items/EXISTING", "zotero://select/library/items/DOWNLOA1"])
        self.assertIn("缺少开放 PDF", result["output"])
        self.assertEqual(common["save"]({**state, "candidates": []})["downloaded_refs"], [])


if __name__ == "__main__":
    unittest.main()
