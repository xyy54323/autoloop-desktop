"""Read Zotero papers and turn their checked evidence into a project report."""

import json
import os
import re
import subprocess
import sys
import time
import unicodedata
from pathlib import Path
from itertools import islice
from hashlib import sha256
from runpy import run_path
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlsplit


FIELDS = {
    "research_method": "研究方法",
    "experimental_method": "实验方法",
    "solved": "解决的问题",
    "unsolved": "没有解决的问题",
}
LIMITATION_TYPES = {"作者局限", "实验未覆盖", "分析推断"}
MAX_PAPERS = 30
MAX_TEXT = 72000
ZOTERO_KEY = re.compile(r"[A-Z0-9]{8}")


def decoded_object(raw):
    if not isinstance(raw, str):
        return {}

    def decode(text, depth=0):
        if depth > 4:
            return {}
        plain = re.fullmatch(r"\s*\x60\x60\x60(?:json)?\s*(.*?)\s*\x60\x60\x60\s*", text, re.I | re.S)
        candidate = plain[1] if plain else text
        try:
            value = json.loads(candidate)
        except ValueError:
            value = None
            decoder = json.JSONDecoder()
            for found in re.finditer(r"[\{\[]", candidate):
                try:
                    value, _ = decoder.raw_decode(candidate, found.start())
                    break
                except ValueError:
                    continue
        if not isinstance(value, dict):
            return {}
        nested = value.get("taskCompletion")
        if isinstance(nested, str) and set(value).issubset({"action", "ph_1", "taskCompletion"}):
            return decode(nested, depth + 1)
        return value

    return decode(raw)


def summarize_text(value, limit=500):
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def analysis_error(reference, reason):
    return {"reference": reference, "reason": reason}


def focus(state, context, agent, prompt, default_cwd):
    cwd = Path(context.request["cwd"]).resolve()
    if cwd == Path(default_cwd).resolve():
        if not state["input"].strip():
            raise ValueError("请选择项目工作区或填写研究方向。")
        prompt += "\n本轮只根据用户填写的研究方向梳理问题。项目情况未知时请明确标注。"
    else:
        prompt += "\n从当前工作区读取项目说明、已有方案、指标和实验记录，对照用户输入，列出确认过的事实和依据。"
    return context.agent(agent, prompt, "research_summary", state, ["input"])


def collection_key(reference):
    link = urlsplit(reference)
    if link.scheme == "zotero" and link.netloc == "select":
        match = re.fullmatch(r"/library/collections/([A-Z0-9]{8})/?", link.path)
        if match:
            return match[1]
    return None


def queue_papers(state, zotero, common, translation):
    references = [*state["downloaded_refs"], *state["zotero_refs"].splitlines()]
    references = list(dict.fromkeys(value.strip() for value in references if isinstance(value, str) and value.strip()))
    issues, papers, seen = [], [], set()
    for reference in references:
        try:
            collection = collection_key(reference)
            if collection:
                items = zotero.get(f"collections/{collection}/items/top?limit={MAX_PAPERS + 1}")
                if len(items) > MAX_PAPERS:
                    issues.append(analysis_error(reference, f"集合较大，本轮读取前 {MAX_PAPERS} 条。可用条目链接分批分析。"))
                    items = items[:MAX_PAPERS]
                records = [(record, None) for record in items if record["data"].get("itemType") not in ("attachment", "note", "annotation")]
            else:
                records = [translation["find_record"](zotero, common, reference)]
        except ValueError as error:
            issues.append(analysis_error(reference, str(error)))
            continue
        except OSError:
            issues.append(analysis_error(reference, "无法从 Zotero 读取所选条目。"))
            continue
        for record, attachment in records:
            key, data = record["key"], record["data"]
            if not ZOTERO_KEY.fullmatch(key):
                continue
            doi = common["normalized_doi"](data.get("DOI") or "")
            identity = doi or key
            if identity in seen:
                continue
            title = summarize_text(data.get("title"), 400) or key
            if len(papers) >= MAX_PAPERS:
                issues.append(analysis_error("论文清单", f"本轮最多分析 {MAX_PAPERS} 篇，请分批选择其余论文。"))
                return {"paper_queue": papers, "paper_issues": issues}
            paper = {"key": key, "title": title, "doi": doi, "attachment": attachment or ""}
            try:
                attachments = translation["pdf_children"](zotero, key)
                pdf = translation["attachment_path"](zotero, paper, attachments, common["TRANSLATIONS"])
            except ValueError as error:
                issues.append(analysis_error(title, str(error)))
                continue
            except OSError:
                issues.append(analysis_error(title, "无法取得本机原文 PDF。"))
                continue
            seen.add(identity)
            papers.append({**paper, "id": f"P{len(papers) + 1}", "path": str(pdf)})
    return {"paper_queue": papers, "paper_issues": issues}


def prepare(state, zotero_script, translation_script):
    if not state["downloaded_refs"] and not state["zotero_refs"].strip():
        return {"paper_queue": [], "paper_issues": [analysis_error("论文清单", "请提供 Zotero 论文或接入上游论文清单。")]}
    common = run_path(zotero_script)
    translation = run_path(translation_script)
    try:
        zotero = common["Zotero"](Path(zotero_script).parent)
    except (OSError, RuntimeError) as error:
        detail = str(error) if isinstance(error, RuntimeError) else "无法连接本机 Zotero。"
        return {"paper_queue": [], "paper_issues": [analysis_error("Zotero", detail)]}
    return queue_papers(state, zotero, common, translation)


def extract_pages(filename):
    from pypdf import PdfReader

    pages, remaining, skipped = [], MAX_TEXT, 0
    with Path(filename).open("rb") as file:
        reader = PdfReader(file)
        count = len(reader.pages)
        limit_per_page = min(MAX_TEXT, max(450, MAX_TEXT // max(1, count)))
        for index, page in enumerate(reader.pages, start=1):
            if remaining <= 0:
                skipped += count - index + 1
                break
            original = (page.extract_text() or "").strip()
            if not original:
                skipped += 1
                continue
            text = original[:min(limit_per_page, remaining)]
            pages.append({"page": index, "text": text, "partial": len(text) < len(original)})
            remaining -= len(text)
    return {"pages": pages, "omitted_pages": skipped}


def read_paper(state, python):
    current, *remaining = state["paper_queue"]
    paper = {key: current[key] for key in ("id", "key", "title", "doi")}
    paper.update({key: current[key] for key in ("link", "date", "research_matches") if current.get(key)})
    try:
        completed = subprocess.run(
            [python, "-B", __file__, "--extract", current["path"]],
            check=True, capture_output=True, encoding="utf-8", timeout=60,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        paper.update(json.loads(completed.stdout))
    except subprocess.TimeoutExpired:
        paper["error"] = "读取原文 PDF 超时。"
    except (OSError, ValueError, subprocess.SubprocessError):
        paper["error"] = "原文 PDF 无法读取，可能缺失、加密或已损坏。"
    if not paper.get("error") and not paper.get("pages"):
        paper["error"] = "PDF 没有可提取的文字，需准备含文字层的原文。"
    return {"paper": paper, "paper_queue": remaining, "paper_draft": ""}


def analyze(state, context, agent, prompt):
    if state["paper"].get("error"):
        return {}
    try:
        return context.agent(agent, prompt, "paper_draft", state, ["paper", "research_summary"], cwd=context.request["runDirectory"])
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return {"paper": {**state["paper"], "error": "分析 Agent 调用失败，请检查模型连接或额度。"}}


def normalized_quote(text):
    text = unicodedata.normalize("NFKC", text).casefold().replace("\u00ad", "")
    return re.sub(r"\s+", "", re.sub(r"(?<=\w)-\s*\n\s*(?=\w)", "", text))


def verified_claims(raw, paper):
    pages = {page["page"]: normalized_quote(page["text"]) for page in paper.get("pages", [])}
    checked = {}
    for field in FIELDS:
        items = raw.get(field)
        claims = []
        for entry in items[:2] if isinstance(items, list) else []:
            if not isinstance(entry, dict):
                continue
            original = entry.get("quote")
            quote = summarize_text(original, 241)
            page = entry.get("page")
            claim = summarize_text(entry.get("claim"))
            kind = entry.get("kind")
            if field == "unsolved" and (not isinstance(kind, str) or kind not in LIMITATION_TYPES):
                continue
            exact = normalized_quote(original) if quote else ""
            if (claim and type(page) is int and 12 <= len(exact) and len(quote) <= 240 and
                    exact in pages.get(page, "")):
                claims.append({"id": f"{paper['id']}.{field}.{len(claims) + 1}", "claim": claim,
                               "page": page, "quote": quote,
                               **({"kind": kind} if field == "unsolved" or field == "research_method" and kind == "算法" else {})})
        checked[field] = claims
    return checked


def save_paper(state):
    paper = state["paper"]
    result = {key: paper[key] for key in ("id", "key", "title", "doi")}
    result.update({key: paper[key] for key in ("link", "date", "research_matches") if paper.get(key)})
    result["partial"] = bool(paper.get("omitted_pages")) or any(page["partial"] for page in paper.get("pages", []))
    issues = []
    if paper.get("error"):
        result["error"] = paper["error"]
        issues.append(analysis_error(paper["title"], paper["error"]))
    else:
        result.update(verified_claims(decoded_object(state["paper_draft"]), paper))
        if not any(result[field] for field in FIELDS):
            result["error"] = "没有通过原文逐字核对的证据。"
            issues.append(analysis_error(paper["title"], result["error"]))
    return {"paper_analysis": [result], "paper_issues": issues, "paper": {}, "paper_draft": ""}


def project_source(root, ref):
    if not isinstance(ref, dict):
        return None
    name, line, quote = (ref.get(k) for k in ("path", "line", "quote"))
    if not isinstance(name, str) or not name or ":" in name or "\x00" in name:
        return None
    relative = Path(name.replace("\\", "/"))
    if relative.is_absolute() or ".." in relative.parts or ".git" in relative.parts:
        return None
    if type(line) is not int or line < 1 or not isinstance(quote, str) or not 8 <= len(quote.strip()) <= 500:
        return None
    try:
        file = (root / relative).resolve()
        rel = file.relative_to(root)
        if not file.is_file() or "文献研究" in rel.parts:
            return None
        with file.open(encoding="utf-8-sig") as source:
            block = "".join(islice(source, line - 1, line - 1 + len(quote.strip().splitlines())))
        if quote.strip() not in block:
            return None
        return {"path": rel.as_posix(), "line": line, "quote": quote.strip()}
    except (OSError, UnicodeError, ValueError, OverflowError, RuntimeError):
        return None


def method_innovation(raw):
    kind = raw.get("method_kind")
    impact = summarize_text(raw.get("impact"))
    return {"method_kind": kind, "impact": impact} if kind in ("new_method", "method_improvement") and impact else {}


def comparison_verdict(raw):
    value = summarize_text(raw).casefold()
    if value in ("different", "covered", "uncertain"):
        return value
    if "different" in value or "不同" in value or "差异" in value:
        return "different"
    if "covered" in value or "覆盖" in value or "相同" in value or "等价" in value:
        return "covered"
    return "uncertain" if value else ""


def contributions(state, context, agent, prompt, default_cwd, literature_only=False):
    root = Path(context.request["cwd"]).resolve()
    plan = state.get("reviewed_search", {})
    methods = plan.get("methods", [])
    def result(items, note, comparisons=()):
        data = {"items": items, "note": note}
        if literature_only:
            data["project_comparisons"] = list(comparisons)
        return {"existing_contributions": data}
    if plan.get("mode") == "仅按研究方向" or (not plan and root == Path(default_cwd).resolve()):
        return result([], "只提供了研究方向，缺少项目材料，无法判断项目已有贡献。")
    try:
        inputs = ["research_summary", "paper_analysis"]
        if plan:
            inputs.append("reviewed_search")
            prompt += ("\n逐项用已批准的方法编号（M1 等）比较已核对的论文证据。"
                       "额外返回 method_comparisons 数组，元素含 method_id、evidence_id、"
                       "paper_method（论文怎么做）、difference（与项目机制的差异或共同点）。"
                       "每项引用该方法对应论文的一条证据。没有证据可留空。"
                       "沿用功能与方法的关联，历史方案可比对，不得把历史方案本身写成当前项目创新。")
        response = context.agent(agent, prompt, "paper_draft", state, inputs)
        draft = decoded_object(response["paper_draft"])
        proposals = draft.get("items")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return result([], "项目材料分析未完成。请检查 Agent 连接后重试。")
    if not isinstance(proposals, list):
        return result([], "项目材料分析结果格式异常，需要重新核查。")
    citations = {claim["id"]: {"title": paper["title"], "key": paper["key"], "link": paper_link(paper), "page": claim["page"], "id": claim["id"]}
                 for paper in state["paper_analysis"] for field in FIELDS for claim in paper.get(field, [])}
    papers_by_id = {paper["id"]: paper for paper in state["paper_analysis"]}
    items = []
    for raw in proposals:
        if not isinstance(raw, dict):
            continue
        title, implementation = (summarize_text(raw.get(k)) for k in ("title", "implementation"))
        source = project_source(root, raw.get("source"))
        method = method_innovation(raw)
        if not title or not implementation or not source or literature_only and not method:
            continue
        experiment = raw.get("experiment")
        verified = None
        if isinstance(experiment, dict):
            record = project_source(root, experiment.get("source"))
            values = {k: summarize_text(experiment.get(k)) for k in ("baseline", "metric", "result")}
            if record and all(value and value in record["quote"] for value in values.values()):
                verified = {**values, "source": record}
        citation = citations.get(summarize_text(raw.get("closest_evidence_id")))
        difference = summarize_text(raw.get("difference")) if citation else ""
        comparison = comparison_verdict(raw.get("comparison"))
        if literature_only and (not difference or comparison != "different" or any(item["title"] == title for item in items)):
            continue
        items.append({"title": title, "implementation": implementation, "source": source, "experiment": verified,
                      "closest": citation if difference else None, "difference": difference,
                      "comparison": comparison if difference and comparison in ("different", "covered") else "uncertain",
                      "missing": summarize_text(raw.get("missing")), **method})
        if len(items) == (3 if literature_only else 5):
            break
    comparisons = []
    if literature_only:
        allowed = {claim["id"] for claim in literature_limitations(state)}
        rows = draft.get("project_comparisons")
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            evidence_id = summarize_text(row.get("evidence_id"))
            relation = summarize_text(row.get("relation"))
            source = project_source(root, row.get("source")) if evidence_id in allowed and relation else None
            if source:
                comparisons.append({"evidence_id": evidence_id, "relation": relation, "source": source})
                allowed.remove(evidence_id)
    update = result(items, "" if items else "本轮未找到可用项目文件及原文片段核对的已实现贡献。", comparisons)
    if methods:
        allowed = {row["id"] for row in methods}
        rows = draft.get("method_comparisons")
        matches = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            method_id, evidence_id, paper_method, difference = (
                summarize_text(row.get(key)) for key in ("method_id", "evidence_id", "paper_method", "difference"))
            paper = papers_by_id.get(evidence_id.split(".", 1)[0], {})
            if (method_id in allowed and evidence_id in citations and
                    method_id in paper.get("research_matches", {}) and paper_method and difference):
                matches.append({"method_id": method_id, "evidence_id": evidence_id,
                                "paper_method": paper_method, "difference": difference, "page": citations[evidence_id]["page"]})
                allowed.remove(method_id)
        update["existing_contributions"]["method_comparisons"] = matches
    return update


def literature_limitations(state):
    return [claim for paper in state["paper_analysis"] for claim in paper.get("unsolved", [])
            if claim["kind"] in ("作者局限", "实验未覆盖")]


def project_comparison_ids(state):
    return {row["evidence_id"] for row in state["existing_contributions"].get("project_comparisons", [])}


def title_key(value):
    return re.sub(r"[\s·/\\\-—_:：,，、()（）]", "", summarize_text(value)).casefold()


def synthesize(state, context, agent, prompt, literature_only=False):
    all_evidence = [claim for paper in state["paper_analysis"] for field in FIELDS for claim in paper.get(field, [])]
    evidence = literature_limitations(state) if literature_only else all_evidence
    evidence_ids = {claim["id"] for claim in evidence}
    all_evidence_ids = {claim["id"] for claim in all_evidence}
    known_project = not state["existing_contributions"].get("note", "").startswith("只提供了研究方向")
    if literature_only and known_project:
        evidence_ids &= project_comparison_ids(state)
    if not evidence_ids:
        return {"innovations": []}
    plan = state.get("reviewed_search", {})
    if plan:
        prompt = prompt.replace("、实验计划", "")
        prompt += "\n候选额外填写 experiment，以一句话说明对照组、指标和准备验证的假设。"
    kwargs = {"cwd": context.request["runDirectory"]} if plan.get("mode") == "仅按研究方向" else {}
    update = context.agent(agent, prompt, "paper_draft", state, ["research_summary", "paper_analysis", "existing_contributions"], **kwargs)
    draft = decoded_object(update.pop("paper_draft"))
    raw_ideas = draft.get("ideas")
    if draft.get("implemented_ideas") is not None or draft.get("unimplemented_ideas") is not None:
        raw_ideas = [*list(draft.get("implemented_ideas") or []), *list(draft.get("unimplemented_ideas") or [])]
    ideas = []
    seen_titles = set()
    counts = {"implemented": 0, "unimplemented": 0, "unknown": 0}
    fields = ("title", "proposal") if literature_only else ("title", "project_problem", "gap", "proposal", "experiment")
    for raw in raw_ideas if isinstance(raw_ideas, list) else []:
        if not isinstance(raw, dict) or not isinstance(raw.get("evidence_ids"), list):
            continue
        cited = list(dict.fromkeys(key for key in raw["evidence_ids"] if isinstance(key, str) and key in evidence_ids))
        idea = {key: summarize_text(raw.get(key)) for key in fields}
        method = method_innovation(raw)
        if literature_only and (not method or title_key(idea["title"]) in seen_titles):
            continue
        if cited and all(idea.values()):
            difference = summarize_text(raw.get("project_difference"))
            source = project_source(Path(context.request["cwd"]).resolve(), raw.get("project_source")) if known_project else None
            status = summarize_text(raw.get("project_status"))
            if not literature_only and status == "implemented":
                continue
            confirmed = known_project and status in ("implemented", "unimplemented") and difference and source
            if literature_only and known_project and not confirmed:
                continue
            group = status if confirmed else "unknown"
            if counts[group] >= 3:
                continue
            terms = raw.get("search_terms")
            terms = dict.fromkeys(term.strip().lower() for term in terms if isinstance(term, str) and
                                  re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9 \-]{9,119}", term.strip())) if isinstance(terms, list) else {}
            ideas.append({**idea, **method, "id": f"I{len(ideas) + 1}", "evidence_ids": cited[:8], "status": "待核查",
                          "project_status": status if confirmed else "unknown",
                          "search_terms": list(terms)[:3], "project_source": source if confirmed else None,
                          "project_difference": difference if confirmed else "",
                          **({"experiment": summarize_text(raw.get("experiment"))} if plan else {})})
            counts[group] += 1
            seen_titles.add(title_key(idea["title"]))
    if literature_only and known_project:
        for item in state.get("existing_contributions", {}).get("items", []):
            if counts["implemented"] >= 3:
                break
            if item.get("comparison") != "different" or title_key(item["title"]) in seen_titles:
                continue
            source = item.get("source")
            closest = item.get("closest") or {}
            evidence_ids = [closest.get("id")] if closest.get("id") in all_evidence_ids else []
            if not source or not evidence_ids or not all((item.get("title"), item.get("implementation"))):
                continue
            ideas.append({"title": item["title"], "proposal": item["implementation"], "id": f"I{len(ideas) + 1}",
                          "evidence_ids": evidence_ids[:8], "status": "待核查", "project_status": "implemented",
                          "search_terms": [], "project_source": source,
                          "project_difference": item.get("difference", "")})
            counts["implemented"] += 1
            seen_titles.add(title_key(item["title"]))
    return {**update, "innovations": ideas}


def prior_art_documents(papers, common, python, run_directory):
    deadline = time.monotonic() + 65
    documents, seen = {}, set()
    with TemporaryDirectory(prefix="prior-art-", dir=run_directory) as directory:
        for paper in papers:
            if len(documents) == 3 or time.monotonic() >= deadline:
                break
            path = Path(directory) / (paper["id"] + ".pdf")
            def extract(content):
                fingerprint = sha256(content).digest()
                if fingerprint in seen:
                    raise ValueError("相近研究全文重复")
                path.write_bytes(content)
                try:
                    result = subprocess.run(
                        [python, "-B", __file__, "--extract", str(path)], check=True, capture_output=True,
                        encoding="utf-8", timeout=max(0.1, min(20, deadline - time.monotonic())),
                        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                except (OSError, subprocess.SubprocessError) as error:
                    raise ValueError("相近研究全文无法解析") from error
                pages = json.loads(result.stdout)["pages"]
                if not pages:
                    raise ValueError("全文没有可提取的文字")
                seen.add(fingerprint)
                return pages
            parsed = []
            try:
                common["download_open_pdf"](paper, deadline, lambda content: parsed.extend(extract(content)))
            except (OSError, ValueError, subprocess.SubprocessError):
                continue
            if parsed:
                documents[paper["id"]] = {
                    "id": paper["id"], "title": paper["title"], "doi": paper["doi"], "link": common["source_url"](paper),
                    "pages": [{"page": page["page"], "text": page["text"][:2200]} for page in parsed[:20]],
                }
    return documents


def verified_comparisons(raw, documents):
    checked = {}
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        key, page, verdict = (row.get(field) for field in ("work_id", "page", "comparison"))
        quote = summarize_text(row.get("quote"), 240)
        difference = summarize_text(row.get("difference"))
        if not isinstance(key, str) or key not in documents or type(page) is not int or verdict not in ("equivalent", "different"):
            continue
        document = documents[key]
        excerpt = next((p["text"] for p in document["pages"] if p["page"] == page), "")
        if (len(quote) >= 12 and difference and normalized_quote(quote) in normalized_quote(excerpt)
                and checked.get(key, {}).get("comparison") != "equivalent"):
            checked[key] = {"id": key, "title": document["title"], "doi": document["doi"],
                            "page": page, "quote": quote, "comparison": verdict, "difference": difference,
                            **({"link": document["link"]} if document.get("link") else {})}
    return list(checked.values())


def approved_novelty_queries(idea, state):
    cited = {evidence.split(".", 1)[0] for evidence in idea["evidence_ids"]}
    targets = {target for paper in state["paper_analysis"] if paper["id"] in cited
               for target in paper.get("research_matches", {})}
    plan = state["reviewed_search"]
    targets.update(method["function_id"] for method in plan.get("methods", [])
                   if method["id"] in targets and method.get("function_id"))
    rows = [row for row in plan["queries"] if row["target"] in targets]
    # Share the approved subset with the downloader so rejected queries are not rewritten.
    return list({row["query"]: row for row in rows}.values())


def novelty_score(assessment, checked, search_complete):
    anchors = {"surface": 2, "incremental": 4, "core": 6, "breakthrough": 8}
    impacts = {"unclear": 0, "plausible": 1, "testable": 2}
    assessment = assessment if isinstance(assessment, dict) else {}
    overlap, delta, impact = (summarize_text(assessment.get(key)) for key in ("overlap", "delta", "impact"))
    reason = summarize_text(assessment.get("reason"))
    verified = next((work for work in checked if work["comparison"] == "equivalent"), None)
    if verified:
        return {"value": 2, "confidence": "高", "kind": "核查评分", "work_id": verified["id"],
                "overlap": "equivalent", "delta": "surface", "impact": impact, "reason": verified["difference"]}
    if overlap not in {"equivalent", "partial", "distinct", "unknown"} or delta not in anchors or impact not in impacts or not reason:
        return {"value": 5, "confidence": "低", "kind": "基准初评",
                "reason": "未取得有效的指标判断，暂用中间档排序。"}
    work_id = summarize_text(assessment.get("work_id"))
    verified = next((work for work in checked if work["id"] == work_id), None)
    if overlap == "equivalent" and verified:
        overlap = "unknown"
        reason = "模型的重合判断与已核对引文不一致，按初评处理。" + reason
    backed = bool(verified and overlap != "unknown")
    confidence = ("高" if search_complete and len(checked) >= 2 else "中") if backed else "低"
    if overlap == "equivalent":
        score = 2
    elif delta == "surface":
        score = 2
    else:
        score = anchors[delta] + impacts[impact]
        if delta == "core":
            score = max(7, score) if impact != "unclear" else 6
        if delta == "breakthrough" and (overlap != "distinct" or confidence != "高"):
            score = min(score, 8)
        elif delta == "breakthrough" and impact == "unclear":
            score = 8
    return {"value": score, "confidence": confidence, "kind": "核查评分" if backed else "初评",
            "work_id": work_id, "overlap": overlap, "delta": delta, "impact": impact, "reason": reason}


def assess_novelty(idea, context, agent, prompt, documents, candidates, search_complete):
    abstracts = [{"id": paper["id"], "title": paper["title"], "doi": paper.get("doi", ""),
                  "abstract": paper.get("abstract", ""), "link": paper.get("link", "")}
                 for paper in candidates if paper["id"] not in documents][:6]
    fields = {"innovation": idea, "public_papers": list(documents.values()), "candidate_abstracts": abstracts}
    try:
        update = context.agent(agent, prompt, "paper_draft", fields, list(fields),
                               cwd=context.request["runDirectory"], timeout=2)
        assessment = decoded_object(update["paper_draft"])
        checked = verified_comparisons(assessment.get("checks"), documents)
    except (OSError, KeyError, TypeError, ValueError, RuntimeError, subprocess.SubprocessError):
        assessment, checked = {}, []
    score = novelty_score(assessment.get("assessment"), checked, search_complete)
    reference = next((paper for paper in abstracts if paper["id"] == score.get("work_id")), None)
    if reference:
        score["reference"] = {key: reference[key] for key in ("title", "doi", "link")}
    return score, checked


def verify_idea(idea, state, context, agent, prompt, common, command, python):
    plan = state.get("reviewed_search")
    search_state = {"max_papers": 12, "search_timeout_minutes": 1, "interleave_results": True}
    if plan:
        queries = approved_novelty_queries(idea, state)
        if not queries:
            citations = idea.get("evidence_ids", [])
            fallback = {**idea, "verification_evidence": citations, "prior_art": [], "verification_search_summary": []}
            score, _ = assess_novelty(idea, context, agent, prompt, {}, [], False)
            return {**fallback, "novelty_score": score, "verification_note": "已批准的检索式未覆盖候选所引用的论文主题。"}
        window = plan.get("publication_range") or {}
        if not window.get("start") or not window.get("end"):
            score, _ = assess_novelty(idea, context, agent, prompt, {}, [], False)
            return {**idea, "novelty_score": score, "verification_note": "缺少本轮已批准检索的发表日期范围。"}
        terms = [row["query"] for row in queries]
        search_state.update(reviewed_search={"queries": queries}, publication_range=window)
    else:
        terms = idea.get("search_terms", [])
        if len(terms) < 2:
            score, _ = assess_novelty(idea, context, agent, prompt, {}, [], False)
            return {**idea, "novelty_score": score, "verification_note": "缺少至少两条按机制和近邻方案设计的检索式。"}
        search_state["queries"] = json.dumps(terms)
    outcome = {**idea, "status": "待核查", "verification_queries": terms,
               "prior_art": [], "search_hits": 0, "fulltexts_checked": 0}
    try:
        result = common["search"](search_state, command)
        outcome["search_hits"] = len(result["candidates"])
        attempts = result.get("search_attempts", [])
        incomplete = result.get("failed_queries") or result.get("search_timed_out") or any(
            source["status"] == "error" for attempt in attempts for source in attempt["sources"])
        outcome["verification_search_summary"] = common["search_summary"](attempts)
        ranked = [paper for paper in result["candidates"] if common["valid_paper_id"](paper["id"])][:6]
        documents = prior_art_documents(ranked, common, python, context.request["runDirectory"])
    except (OSError, KeyError, TypeError, ValueError, RuntimeError, subprocess.SubprocessError):
        score, _ = assess_novelty(idea, context, agent, prompt, {}, [], False)
        return {**outcome, "novelty_score": score, "verification_note": "检索或全文读取未完成。"}
    score, checked = assess_novelty(idea, context, agent, prompt, documents, ranked, not incomplete and len(terms) >= 2)
    status = "待核查"
    reasons = []
    if incomplete:
        reasons.append("部分检索来源未返回有效响应")
    if not documents:
        reasons.append("未取得可读的相近论文全文")
    elif not checked:
        reasons.append("取得全文，但未核对到能判断机制重合或差异的引文")
    elif len(checked) < 2 or len(checked) != len(documents) or ranked[0]["id"] not in documents:
        reasons.append("尚未完成最相近论文的逐项原文比对")
    if len(terms) < 2:
        reasons.append("查新检索式不足两条")
    if not (idea.get("project_source") or (plan or {}).get("mode") == "仅按研究方向"):
        reasons.append("项目对照基线尚未明确")
    note = "；".join(reasons) + "。" if reasons else ""
    if any(row["comparison"] == "equivalent" for row in checked):
        status, note = "已有等价方案", ""
    elif ((idea.get("project_source") or (plan or {}).get("mode") == "仅按研究方向")
          and len(terms) >= 2 and not incomplete
          and len(checked) >= 2 and len(checked) == len(documents) and ranked[0]["id"] in documents):
        status, note = "在本次检索范围内未发现等价方案", ""
    return {**outcome, "status": status, "verification_note": note, "novelty_score": score,
            "prior_art": checked, "fulltexts_checked": len(checked)}


def verify(state, context, agent, prompt, zotero_script, command, python=None):
    ideas = state["innovations"]
    if not ideas or python is None:
        return {}
    common = run_path(zotero_script)
    checked = {idea["id"]: verify_idea(idea, state, context, agent, prompt, common, command, python)
               for idea in ideas}
    return {"innovations": [checked.get(idea["id"], idea) for idea in ideas]}


def markdown_cell(value):
    return summarize_text(value, 1000).replace("|", r"\|")


def paper_link(paper):
    return paper.get("link") or f"zotero://select/library/items/{paper['key']}"


def literature_text(text):
    return re.sub(r"([\\`*_\[\]<>&!~])", r"\\\1", " ".join(text.split()))


def markdown_table_cell(value):
    return summarize_text(value, 1200).replace("|", r"\|").replace("\n", " ")


def literature_citation(paper, page=None, label=None):
    doi = paper.get("doi")
    link = "https://doi.org/" + quote(doi, safe="/") if doi else paper_link(paper)
    label = literature_text(label or paper["title"])
    return f"[{label}]({link})" + (f"（PDF 第 {page} 页）" if page else "")


def prior_art_citation(work):
    link = work.get("link")
    if not link and re.fullmatch(r"W[0-9]+", work["id"]):
        link = "https://openalex.org/" + work["id"]
    if not link and not work.get("doi"):
        return f"{literature_text(work['title'])}（PDF 第 {work['page']} 页）"
    return literature_citation({**work, "link": link}, work["page"])


def file_reference(source):
    return f"{literature_text(source['path'])} 第 {source['line']} 行"


def brief_line(text):
    return literature_text(re.split(r"[。！？]", text, maxsplit=1)[0].strip())


def novelty_report(ideas):
    lines = ["", "## 新颖性检查", ""]
    if not ideas:
        return [*lines, "本轮没有需检查的候选。"]
    for idea in ideas:
        status = "查新未完成" if idea["status"] == "待核查" else idea["status"]
        lines.append(f"- **{literature_text(idea['title'])}** · {status}")
        lines.extend(novelty_score_lines(idea, "  "))
        if "search_hits" in idea:
            lines.append(f"  - 核查范围 · {len(idea['verification_queries'])} 条检索式，"
                         f"{idea['search_hits']} 篇候选文献，{idea['fulltexts_checked']} 篇有可核对的全文引文。")
        elif idea.get("verification_evidence"):
            lines.append(f"  - 核查范围 · 已批准的检索式未覆盖所引用的 {len(idea['verification_evidence'])} 条论文证据。")
        lines.extend("  " + row for row in idea.get("verification_search_summary", []))
        for work in idea.get("prior_art", []):
            comparison = "机制等价" if work["comparison"] == "equivalent" else "机制差异"
            citation = prior_art_citation(work)
            lines.append(f"  - {comparison} · {citation} · {literature_text(work['difference'])} "
                         f"· 原文「{literature_text(work['quote'])}」")
        if note := idea.get("verification_note"):
            lines.append(f"  - 查新说明 · {literature_text(note)}")
    return lines


def novelty_score_lines(idea, indent=""):
    score = idea.get("novelty_score")
    if not score:
        return []
    overlap = {"equivalent": "基本相同", "partial": "部分重合", "distinct": "核心不同", "unknown": "待确认"}
    delta = {"surface": "表面变化", "incremental": "局部实质改进", "core": "核心差异", "breakthrough": "突破性差异"}
    impact = {"unclear": "作用待确认", "plausible": "能解释实际作用", "testable": "有可验证的对照"}
    lines = [f"{indent}- 新颖性 · **{score['value']}/10** · {score['kind']} · 把握{score['confidence']}"]
    if score.get("delta") in delta:
        lines.append(f"{indent}- 指标 · 重合程度：{overlap[score['overlap']]}；差异层级：{delta[score['delta']]}；"
                     f"差异作用：{impact.get(score['impact'], '原文已确认等价方案')}。")
    lines.append(f"{indent}- 评分理由 · {literature_text(score['reason'])}")
    if work := next((work for work in idea.get("prior_art", []) if work["id"] == score.get("work_id")), None):
        lines.append(f"{indent}- 评分对照 · {prior_art_citation(work)}")
    elif reference := score.get("reference"):
        citation = literature_citation(reference) if reference.get("doi") or reference.get("link") else literature_text(reference["title"])
        lines.append(f"{indent}- 评分线索 · {citation}（题录或摘要）")
    return lines


def project_function_report(plan, existing, papers, papers_by_id):
    methods = plan.get("methods", [])
    functions = plan.get("functions", [])
    if not functions and not methods:
        return []
    comparisons = {row["method_id"]: row for row in existing.get("method_comparisons", [])}
    active = set(plan.get("active_functions", []))
    lines = ["", "## 项目功能、技术与文献对照" if functions else "## 项目技术方法对照", ""]
    for function in functions or [{}]:
        if function:
            key = function["id"]
            lines.extend([f"### {key} · {literature_text(function['name'])}", "",
                          f"- 操作 · {literature_text(function['actor'])} · {literature_text(function['outcome'])}",
                          f"- 功能依据 · {file_reference(function['source'])}"])
            if test := function.get("test_source"):
                lines.append(f"- {function['validation']} · {file_reference(test)}")
            else:
                lines.append("- 实测状态 · 待核对。")
            if key not in active:
                lines.extend(["- 本轮未纳入检索。", ""])
                continue
        related = [method for method in methods if not function or method["function_id"] == key]
        for method in related:
            comparison = comparisons.get(method["id"])
            if function:
                variant = "历史方案" if method["variant"] == "historical" else "当前方案"
                lines.append(f"- **{method['id']} · {literature_text(method['name'])}** · {variant} · "
                             f"{literature_text(method['mechanism'])} · {file_reference(method['source'])}")
                if test := method.get("test_source"):
                    lines.append(f"  - {method['validation']} · {file_reference(test)}")
                else:
                    lines.append("  - 验证状态 · 待核对。")
            else:
                lines.append(f"- **{method['id']} · {literature_text(method['name'])}**　{literature_text(method['mechanism'])} · {file_reference(method['source'])}")
            if comparison:
                paper = papers_by_id[comparison["evidence_id"].split(".", 1)[0]]
                lines.append(f"  - 论文机制 · {literature_text(comparison['paper_method'])} · {literature_citation(paper, comparison['page'])}")
                lines.append(f"  - 对照结果 · {literature_text(comparison['difference'])}")
            else:
                lines.append("  - 本轮没有足够的论文证据判断机制差异。")
        if function:
            if not related:
                lines.append("- 项目技术依据待核对。")
            targets = {key, *(method["id"] for method in related)}
            matches = [literature_citation(paper) for paper in papers if targets.intersection(paper.get("research_matches", {}))]
            lines.extend(["- 关联论文 · " + "、".join(matches) if matches else "- 本轮未取得直接对应的论文原文。", ""])
    if notes := plan.get("evidence_notes"):
        lines.extend(["", "项目证据待核对", *("- " + literature_text(note) for note in notes)])
    return lines


def literature_report(state, export_sections=False):
    existing = state["existing_contributions"]
    plan = state.get("reviewed_search", {})
    contributions = [item for item in existing.get("items", []) if item["comparison"] == "different" and item["closest"]]
    comparisons = {row["evidence_id"]: row for row in existing.get("project_comparisons", [])}
    papers = state["paper_analysis"]
    papers_by_id = {paper["id"]: paper for paper in papers}
    gaps = {claim["id"]: claim for claim in literature_limitations(state)}
    for idea in state["innovations"]:
        if idea.get("project_status") != "implemented" or not idea.get("project_source"):
            continue
        evidence_id = next((key for key in idea.get("evidence_ids", []) if key in gaps), "")
        if not evidence_id or any(item["title"] == idea["title"] for item in contributions):
            continue
        contributions.append({"title": idea["title"], "implementation": idea["proposal"],
                              "source": idea["project_source"],
                              "closest": {"id": evidence_id, "page": gaps[evidence_id]["page"]},
                              "difference": idea.get("project_difference", "")})
    relevant = set(comparisons) | {item["closest"]["id"] for item in contributions}
    ranked = {evidence_id.split(".", 1)[0] for evidence_id in relevant}
    functions = {row["id"]: row["name"] for row in plan.get("functions", [])}
    targets_to_function = {**{key: key for key in functions},
                           **{row["id"]: row["function_id"] for row in plan.get("methods", []) if row.get("function_id")}}

    def linked_functions(evidence_ids):
        targets = {target for evidence in evidence_ids
                   for target in papers_by_id.get(evidence.split(".", 1)[0], {}).get("research_matches", {})}
        ids = {targets_to_function.get(target) for target in targets}
        names = [literature_text(name) for key, name in functions.items() if key in ids]
        return f" · 对应功能：{'、'.join(names)}" if names else ""

    lines = []
    if plan:
        lines.extend(["## 研究问题摘要", "", literature_text(plan["summary"]), "", "技术范围 · " + literature_text(plan["domain"]), ""])
    else:
        lines.extend(["## 研究问题摘要", "", literature_text(state.get("research_summary", "")), ""])
    table_start = len(lines)
    lines.extend(["## 逐篇论文分析", "", f"本轮共 {len(papers)} 篇。", ""])
    headers = ["论文", "发表日期", "原文核对", "解决了什么问题", "研究方法", "实验方法", "未解决的问题", "纳入依据"]
    lines.extend(["| " + " | ".join(headers) + " |", "|" + "|".join("---" for _ in headers) + "|"])
    sorted_papers = sorted(papers, key=lambda row: row["id"] not in ranked)
    for paper in sorted_papers:
        published = paper.get("date") or "—"
        if paper.get("error"):
            status = f"无法读取 · {paper['error']}"
        elif paper.get("partial"):
            status = "部分核对 · 结论以已读取页为限"
        else:
            status = "已核对"
        algorithms = [claim for claim in paper.get("research_method", []) if claim.get("kind") == "算法"]
        methods = algorithms or paper.get("experimental_method", [])
        limits = [claim for claim in paper.get("unsolved", []) if claim["id"] in gaps]
        fields = [paper.get("solved", []), paper.get("research_method", []), methods, limits]

        def claim_cell(claims):
            entries = [f"{brief_line(claim['claim'])}（PDF 第 {claim['page']} 页）" for claim in claims[:2]]
            return markdown_table_cell("；".join(entries)) if entries else "—"

        matches = []
        for target, reason in paper.get("research_matches", {}).items():
            name = functions.get(targets_to_function.get(target))
            label = f"{target} · {name}" if name else target
            matches.append(f"{literature_text(label)}：{literature_text(reason)}")
        cells = [
            literature_citation(paper, label=f"{paper['id']} · {paper['title']}"),
            markdown_table_cell(published),
            markdown_table_cell(status),
            claim_cell(fields[0]),
            claim_cell(fields[1]),
            claim_cell(fields[2]),
            claim_cell(fields[3]),
            markdown_table_cell("；".join(matches)) if matches else "—",
        ]
        lines.append("| " + " | ".join(cells) + " |")
    if state.get("paper_issues"):
        lines.extend(["", "原文核对记录", ""])
        lines.extend(f"- {literature_text(issue['reference'])} · {literature_text(issue['reason'])}"
                     for issue in state["paper_issues"])

    table_end = len(lines)
    direction_only = existing.get("note", "").startswith("只提供了研究方向")
    lines.extend(project_function_report(plan, existing, papers, papers_by_id))
    if not plan or not direction_only:
        lines.extend(["", "## 我的创新点", ""])
        if not contributions:
            lines.append(existing.get("note") or "本轮未找到有源码依据和直接文献对照的已实现创新点。")
    for item in contributions:
        closest = item["closest"]
        paper = papers_by_id.get(closest["id"].split(".", 1)[0], closest)
        lines.append(f"- **{literature_text(item['title'])}**　{brief_line(item['implementation'])}。 "
                     f"{literature_citation(paper, closest['page'], '对照论文')} · {file_reference(item['source'])}"
                     + linked_functions([closest["id"]]))

    if plan and direction_only:
        lines.extend(["", "## 文献空白", "", *(
            [f"- {brief_line(claim['claim'])} · {literature_citation(papers_by_id[key.split('.', 1)[0]], claim['page'])}"
             for key, claim in gaps.items()] or ["本轮没有取得可核对的文献空白证据。"]),
        ])
    lines.extend(["", "## 待实现研究方向", ""])
    eligible = gaps if direction_only else comparisons
    proposals = []
    for idea in state["innovations"]:
        if idea.get("project_status") == "implemented" or idea.get("status") == "已实现项目贡献":
            continue
        ids = [key for key in idea["evidence_ids"] if key in eligible and key in gaps]
        if not ids or idea["status"] == "已有等价方案" or (not direction_only and not idea.get("project_source")):
            continue
        references = "、".join(literature_citation(papers_by_id[key.split(".", 1)[0]], gaps[key]["page"], f"对照 {key.split('.', 1)[0]}") for key in ids)
        scope = "（同类方法比对证据有限）" if idea["status"] == "待核查" else ""
        proposals.append(f"- **{literature_text(idea['title'])}**　{brief_line(idea['proposal'])}。 {references}{scope}"
                         + linked_functions(ids))
        if idea.get("experiment"):
            proposals.append(f"  - 验证实验 · {literature_text(idea['experiment'])}")
    lines.extend(proposals or ["本轮没有证据充分、可与项目或研究方向直接对应的待实现方向。"])
    novelty = novelty_report(state["innovations"])
    result = {"output": "\n".join([*lines, *novelty])}
    if export_sections:
        result["report_sections"] = {
            "conclusion": "\n".join([*lines[:table_start], *lines[table_end:]]),
            "analysis": "\n".join(lines[table_start:table_end]),
            "novelty": "\n".join(novelty).lstrip(),
        }
    return result


def report(state):
    if state["paper_analysis"] and not any(
        any(paper.get(field) for field in FIELDS) for paper in state["paper_analysis"]
    ):
        raise ValueError("论文分析失败，全部论文均未生成可核对的原文证据。")
    lines = ["## 1. 本项目研究问题摘要", state["research_summary"], "", "## 2. 逐篇论文分析表"]
    papers = state["paper_analysis"]
    if papers:
        lines.extend(["| 论文 | " + " | ".join(FIELDS.values()) + " |", "|---|---|---|---|---|"])
    for paper in papers:
        title = f"[{markdown_cell(paper['title'])}]({paper_link(paper)})"
        if paper.get("partial"):
            title += "（部分页或文字未提取）"
        cells = []
        for field in FIELDS:
            entries = []
            for claim in paper.get(field, []):
                label = f"{claim['kind']}： " if claim.get("kind") else ""
                entries.append(f"{label}{markdown_cell(claim['claim'])}（PDF 第 {claim['page']} 页，{claim['id']}）")
            cells.append("；".join(entries) or ("—" if paper.get("error") and field != "research_method" else
                                             paper.get("error", "未找到可核对的原文证据")))
        lines.append("| " + " | ".join([title, *cells]) + " |")
    if state["paper_issues"]:
        lines.append("")
        lines.extend(f"- {markdown_cell(issue['reference'])}：{markdown_cell(issue['reason'])}" for issue in state["paper_issues"])
    lines.extend(["", "## 3. 本项目已有贡献（按项目证据核对）"])
    existing = state["existing_contributions"]
    if existing.get("note"):
        lines.append(existing["note"])
    for item in existing.get("items", []):
        source = item["source"]
        lines.extend(["", f"### {item['title']}", f"- 已实现：{item['implementation']}",
                      f"- 项目依据：{source['path']} 第 {source['line']} 行 · {summarize_text(source['quote'])}"])
        closest = item["closest"]
        if closest:
            lines.append(f"- 本轮最接近的论文：[{markdown_cell(closest['title'])}]({paper_link(closest)})，PDF 第 {closest['page']} 页（{closest['id']}）。{item['difference']}")
            comparison = {"different": "与该论文存在上述差异", "covered": "该论文已覆盖此做法，当前仅能确认项目实现", "uncertain": "尚不能判断差异"}
            lines.append(f"- 文献对比结论：{comparison[item['comparison']]}。")
        else:
            lines.append("- 文献差异待核对，本轮缺少可用于比较的论文证据。")
        exp = item["experiment"]
        if exp:
            lines.append(f"- 已有对比实验支持：基线 {exp['baseline']}，指标 {exp['metric']}，结果 {exp['result']}（{exp['source']['path']} 第 {exp['source']['line']} 行）。")
        else:
            lines.append("- 已实现，对比效果仍需验证。缺少可核对基线、指标和结果的实验记录。")
        if item["missing"]:
            lines.append(f"- 待验证：{item['missing']}")
    lines.extend(["", "## 4. 待验证的新机制与新颖性核查"])
    if not state["innovations"]:
        lines.append("未形成有原文证据支撑的候选创新点。")
    for idea in state["innovations"]:
        lines.extend([
            "", f"### {idea['id']} · {idea['title']}",
            f"- 项目卡点：{idea['project_problem']}",
            f"- 论文缺口：{idea['gap']}",
            f"- 原文证据：{', '.join(idea['evidence_ids'])}",
            f"- 改进思路：{idea['proposal']}",
            f"- 最小实验：{idea['experiment']}",
            f"- 核查状态：{idea['status']}",
        ])
        source = idea.get("project_source")
        lines.extend(novelty_score_lines(idea))
        if source:
            lines.append(f"- 项目现状：{idea['project_difference']}（{source['path']} 第 {source['line']} 行）")
        terms = idea.get("search_terms")
        if terms:
            lines.append(f"- 补搜检索式：{' / '.join(terms)}")
        if "search_hits" in idea:
            lines.append(f"- 核查范围：{idea['search_hits']} 篇候选，{idea['fulltexts_checked']} 篇全文有可核对的对照引文。")
        for work in idea.get("prior_art", []):
            lines.append(f"- 全文对照：{prior_art_citation(work)}。{work['difference']} 原文：{work['quote']}")
        lines.extend(idea.get("verification_search_summary", []))
        if idea.get("verification_note"):
            lines.append(f"- 待核查原因：{idea['verification_note']}")
    return {"output": "\n".join(lines)}


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--extract":
    print(json.dumps(extract_pages(sys.argv[2]), ensure_ascii=False))
