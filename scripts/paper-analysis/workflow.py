"""Read Zotero papers and turn their checked evidence into a project report."""

import json
import os
import re
import subprocess
import sys
import unicodedata
from pathlib import Path
from itertools import islice
from runpy import run_path
from urllib.parse import urlsplit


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
    plain = re.fullmatch(r"\s*\x60\x60\x60(?:json)?\s*(.*?)\s*\x60\x60\x60\s*", raw, re.I | re.S)
    try:
        value = json.loads(plain[1] if plain else raw)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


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
    if current.get("link"):
        paper["link"] = current["link"]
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
                               "page": page, "quote": quote, **({"kind": kind} if field == "unsolved" else {})})
        checked[field] = claims
    return checked


def save_paper(state):
    paper = state["paper"]
    result = {key: paper[key] for key in ("id", "key", "title", "doi")}
    if paper.get("link"):
        result["link"] = paper["link"]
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
        if not file.is_file() or (file.name == "研究报告.md" and "文献研究" in rel.parts):
            return None
        with file.open(encoding="utf-8-sig") as source:
            block = "".join(islice(source, line - 1, line - 1 + len(quote.strip().splitlines())))
        if quote.strip() not in block:
            return None
        return {"path": rel.as_posix(), "line": line, "quote": quote.strip()}
    except (OSError, UnicodeError, ValueError, OverflowError, RuntimeError):
        return None


def contributions(state, context, agent, prompt, default_cwd):
    root = Path(context.request["cwd"]).resolve()
    def result(items, note):
        return {"existing_contributions": {"items": items, "note": note}}
    if root == Path(default_cwd).resolve():
        return result([], "只提供了研究方向，缺少项目材料，无法判断项目已有贡献。")
    try:
        response = context.agent(agent, prompt, "paper_draft", state, ["research_summary", "paper_analysis"])
        proposals = decoded_object(response["paper_draft"]).get("items")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return result([], "项目材料分析未完成。请检查 Agent 连接后重试。")
    if not isinstance(proposals, list):
        return result([], "项目材料分析结果格式异常，需要重新核查。")
    citations = {claim["id"]: {"title": paper["title"], "key": paper["key"], "link": paper_link(paper), "page": claim["page"], "id": claim["id"]}
                 for paper in state["paper_analysis"] for field in FIELDS for claim in paper.get(field, [])}
    items = []
    for raw in proposals:
        if not isinstance(raw, dict):
            continue
        title, implementation = (summarize_text(raw.get(k)) for k in ("title", "implementation"))
        source = project_source(root, raw.get("source"))
        if not title or not implementation or not source:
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
        comparison = summarize_text(raw.get("comparison"))
        items.append({"title": title, "implementation": implementation, "source": source, "experiment": verified,
                      "closest": citation if difference else None, "difference": difference,
                      "comparison": comparison if difference and comparison in ("different", "covered") else "uncertain",
                      "missing": summarize_text(raw.get("missing"))})
        if len(items) == 5:
            break
    return result(items, "" if items else "本轮未找到可用项目文件及原文片段核对的已实现贡献。")


def synthesize(state, context, agent, prompt):
    evidence_ids = {claim["id"] for paper in state["paper_analysis"] for field in FIELDS for claim in paper.get(field, [])}
    if not evidence_ids:
        return {"innovations": []}
    update = context.agent(agent, prompt, "paper_draft", state, ["research_summary", "paper_analysis", "existing_contributions"],
                           cwd=context.request["runDirectory"])
    raw_ideas = decoded_object(update.pop("paper_draft")).get("ideas")
    ideas = []
    for raw in raw_ideas if isinstance(raw_ideas, list) else []:
        if not isinstance(raw, dict) or not isinstance(raw.get("evidence_ids"), list):
            continue
        cited = list(dict.fromkeys(key for key in raw["evidence_ids"] if isinstance(key, str) and key in evidence_ids))
        idea = {key: summarize_text(raw.get(key)) for key in ("title", "project_problem", "gap", "proposal", "experiment")}
        if cited and all(idea.values()):
            ideas.append({**idea, "id": f"I{len(ideas) + 1}", "evidence_ids": cited[:8], "status": "待补搜"})
        if len(ideas) == 3:
            break
    return {**update, "innovations": ideas}


def public_search_terms(ideas, papers):
    by_id = {paper["id"]: paper for paper in papers}
    terms = []
    for idea in ideas:
        for evidence_id in idea["evidence_ids"]:
            paper = by_id.get(evidence_id.split(".", 1)[0])
            if not paper or not paper.get("doi"):
                continue
            # Queries are drawn from bibliographic titles with a DOI, never from the project summary.
            words = re.findall(r"[\w-]+", paper["title"], flags=re.UNICODE)
            if not words:
                continue
            term = " ".join(words[:12])[:160]
            if len(term) >= 3 and term not in terms:
                terms.append(term)
            if len(terms) == 3:
                return terms
    return terms


def verify(state, context, agent, prompt, zotero_script, command):
    ideas = state["innovations"]
    queries = public_search_terms(ideas, state["paper_analysis"])
    if not queries:
        return {}
    try:
        common = run_path(zotero_script)
        search = common["search"]({"queries": json.dumps(queries), "max_papers": 12, "search_timeout_minutes": 1}, command)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError):
        return {"paper_issues": [analysis_error("创新点补搜", "公开文献检索暂未成功。")]}
    already = {paper["doi"] for paper in state["paper_analysis"] if paper["doi"]}
    sources = {paper["id"]: {key: paper[key] for key in ("id", "title", "doi", "abstract")}
               for paper in search["candidates"] if paper["doi"] not in already and paper["abstract"]}
    if not sources:
        return {"paper_issues": [analysis_error("创新点补搜", "本轮检索未返回可与候选方向核对的摘要。")]}
    try:
        update = context.agent(agent, prompt, "paper_draft", {**state, "public_papers": list(sources.values())[:24]},
                               ["innovations", "public_papers"], cwd=context.request["runDirectory"])
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return {"paper_issues": [analysis_error("创新点补搜", "已取得检索结果，核查 Agent 暂未成功。")]}
    raw = decoded_object(update.pop("paper_draft")).get("checks")
    checked = {}
    for entry in raw if isinstance(raw, list) else []:
        if not isinstance(entry, dict):
            continue
        idea_id, closest = entry.get("idea_id"), entry.get("closest_id")
        difference = summarize_text(entry.get("difference"))
        if (isinstance(idea_id, str) and isinstance(closest, str) and closest in sources and
                difference and isinstance(entry.get("covered"), bool)):
            source = sources[closest]
            checked[idea_id] = {
                "status": "公开摘要显示已有研究覆盖" if entry["covered"] else "已对照相近研究，待进一步验证",
                "closest_work": {"id": closest, "title": source["title"], "doi": source["doi"]},
                "difference": difference,
            }
    return {**update, "innovations": [{**idea, **checked.get(idea["id"], {})} for idea in ideas]}


def markdown_cell(value):
    return summarize_text(value, 1000).replace("|", r"\|")


def paper_link(paper):
    return paper.get("link") or f"zotero://select/library/items/{paper['key']}"


def report(state):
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
    lines.extend(["", "## 3. 本项目已有创新点（按项目证据核对）"])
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
    lines.extend(["", "## 4. 本项目候选创新点（下一步可尝试）"])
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
        work = idea.get("closest_work")
        if work:
            lines.append(f"- 最接近研究：[{markdown_cell(work['title'])}](https://openalex.org/{work['id']})。{idea['difference']}")
    return {"output": "\n".join(lines)}


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--extract":
    print(json.dumps(extract_pages(sys.argv[2]), ensure_ascii=False))
