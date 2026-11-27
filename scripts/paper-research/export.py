"""Export the PDFs acquired for this run beside its Markdown report."""

import os
import re
import json
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from hashlib import sha256
from pathlib import Path
from runpy import run_path
from shutil import copyfileobj
from tempfile import NamedTemporaryFile
from urllib.parse import quote
from os.path import relpath


def output_folder(context, default_workspace):
    root = Path(context.request["cwd"]).resolve()
    if root == Path(default_workspace).resolve():
        root = Path(context.request["runDirectory"]).resolve().parents[2]
    session = context.request["session"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,81}", session):
        raise ValueError("文献研究的运行编号无效。")
    folder = root / "文献研究" / session
    folder.resolve().relative_to(root)
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def write_atomic(target, write):
    temp = NamedTemporaryFile(dir=target.parent, delete=False)
    staged = Path(temp.name)
    try:
        with temp:
            write(temp)
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)


def copy_pdf(source, target):
    with source.open("rb") as pdf:
        if not pdf.read(1):
            raise ValueError("PDF 附件为空。")
        pdf.seek(0)
        write_atomic(target, lambda dest: copyfileobj(pdf, dest))


def valid_translation(source):
    try:
        with source.open("rb") as pdf:
            if source.is_symlink() or pdf.read(5) != b"%PDF-":
                return False
            pdf.seek(max(0, source.stat().st_size - 2048))
            return b"%%EOF" in pdf.read()
    except OSError:
        return False


VERSIONS = {"mono": "中文版.pdf", "dual": "中英对照版.pdf"}


def research_archive_pdf(source, folder, filenames):
    archive = folder.parent.resolve()
    if not source.is_relative_to(archive):
        return False
    parts = source.relative_to(archive).parts
    return (len(parts) == 4 and re.fullmatch(r"[a-zA-Z0-9_-]{1,81}", parts[0])
            and parts[1] == "论文" and parts[3] in filenames)


def workspace_pdf(value, context, default_workspace):
    folder = output_folder(context, default_workspace)
    workspace = Path(context.request["cwd"]).resolve()
    source = (workspace / value).resolve()
    if not (source.is_relative_to(workspace) or source.is_relative_to(folder.resolve())
            or research_archive_pdf(source, folder, {"原文.pdf"})):
        raise ValueError("请使用工作区内的 PDF 文件。")
    if source.suffix.lower() != ".pdf" or not source.is_file():
        raise ValueError("工作区内找不到指定的 PDF。")
    return source


def paper_metadata(source, folder):
    if source.name == "原文.pdf" and (source.is_relative_to((folder / "论文").resolve())
                                     or research_archive_pdf(source, folder, {"原文.pdf"})):
        metadata = source.with_name("文献信息.json")
        if metadata.is_file() and metadata.resolve().parent == source.parent and metadata.stat().st_size <= 10_000:
            try:
                data = json.loads(metadata.read_text(encoding="utf-8"))
                if isinstance(data, dict) and all(isinstance(data.get(key), str) for key in ("title", "doi")):
                    result = {key: data[key] for key in ("title", "doi", "date", "source") if isinstance(data.get(key), str)}
                    matches = data.get("research_matches")
                    if isinstance(matches, dict):
                        result["research_matches"] = {key: value for key, value in matches.items() if isinstance(value, str)}
                    return result
            except (OSError, ValueError):
                pass
    return {"title": source.stem, "doi": ""}


def inspect_pdf(content, python, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ValueError("达到全文下载时限")
    try:
        subprocess.run([python, "-B", "-c",
                        "from pypdf import PdfReader; import io, sys; "
                        "PdfReader(io.BytesIO(sys.stdin.buffer.read())).pages[0]"],
                       input=content, capture_output=True, check=True, timeout=min(12, remaining),
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError("PDF 无法解析、缺页或已加密") from error


def reserve_papers(state, context, tool, command, node, rewrite_prompt, known_ids):
    try:
        queries = tool["query_strings"](state["queries"], 6)[3:]
        if not queries:
            return [], ""
        extra = tool["search_workspace_papers"](
            {**state, "queries": json.dumps(queries), "search_timeout_minutes": 1},
            context, {**node, "prompt": rewrite_prompt}, command)
        candidates = [paper for paper in extra["candidates"] if paper["id"] not in known_ids]
        if not candidates:
            return [], extra.get("search_note") or "补搜没有返回新的候选。"
        update = context.agent(node["agentId"], node["prompt"], "selected_papers",
                               {"input": state["input"], "candidates": candidates}, ["input", "candidates"],
                               cwd=context.request["runDirectory"], timeout=1)
        return tool["selected_papers"]({"candidates": candidates, **update}, limit=len(candidates)), (
            "部分补搜未完成。" if extra.get("failed_queries") else "")
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError):
        return [], "补搜或相关性筛选未完成。"


def decoded_json(raw, default=None):
    text = (raw or "").strip()
    fence = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.S | re.I)
    try:
        return json.loads(fence[1] if fence else text)
    except (TypeError, ValueError):
        return default


def pdf_first_pages(content, python, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ValueError("达到全文下载时限")
    try:
        result = subprocess.run(
            [python, "-B", "-c",
             "from pypdf import PdfReader; import io,sys; "
             "reader=PdfReader(io.BytesIO(sys.stdin.buffer.read())); "
             "print('\\n'.join((page.extract_text() or '') for page in reader.pages[:2]))"],
            input=content, capture_output=True, check=True, timeout=min(12, remaining),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return result.stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError("PDF 无法解析、缺页或已加密") from error


def compact_identity(value):
    return re.sub(r"\W+", "", (value or "").casefold())


def pdf_matches_paper(text, paper):
    haystack = compact_identity(text)
    title = compact_identity(paper.get("title") or "")
    if title:
        if title in haystack:
            return True
        prefix = title[:min(80, len(title))]
        if len(prefix) >= 24 and prefix in haystack:
            return True
    doi = compact_identity(paper.get("doi") or "")
    if doi and doi in haystack:
        return True
    words = {word for word in re.findall(r"[a-z0-9]{4,}", (paper.get("title") or "").casefold())}
    if len(words) >= 4:
        return sum(word in haystack for word in words) / len(words) >= 0.7
    characters = re.sub(r"\s+", "", paper.get("title") or "")
    if len(characters) >= 10:
        pairs = {characters[index:index + 2] for index in range(len(characters) - 1)}
        return sum(pair in haystack for pair in pairs) / len(pairs) >= 0.7
    return False


def download_to_workspace(state, context, default_workspace, tool, python, command, node,
                          rewrite_prompt="", fallback_prompt="", fallback_agent="codex"):
    papers = tool["selected_papers"](state, limit=len(state["candidates"]))
    reviewed = state.get("reviewed_search")
    matches = state.get("research_matches", {})
    goal = tool["download_setting"](state, "max_papers", 30, "原文目标篇数")
    note = "" if papers else (state.get("search_note") or "首轮没有筛选出符合研究方向的论文。")
    folder = output_folder(context, default_workspace)
    window = tool["workspace_publication_range"](state)
    refs, lines, failures = [], [], []
    seen_ids, seen_dois, seen_titles, seen_files = set(), set(), set(), set()
    started = time.monotonic()
    deadline = started + 12 * 60
    direct_deadline = started + 7 * 60

    def save(paper, local=None, recovered_url=None, stage_deadline=direct_deadline):
        key = paper["id"]
        doi = tool["normalized_doi"](paper.get("doi") or "")
        title = (tool["paper_identity"](paper["title"]), tool["paper_identity"]((paper.get("authors") or [""])[0]))
        if key in seen_ids or doi and doi in seen_dois or title in seen_titles or not tool["valid_paper_id"](key):
            return
        if not tool["in_publication_range"](paper.get("date"), window):
            lines.append(f"- 发表日期不在本轮范围内 · {markdown_text(paper['title'])}")
            return
        directory = folder / "论文" / key
        target = directory / "原文.pdf"
        try:
            directory.resolve().relative_to(folder.resolve())
            if target.resolve().parent != directory.resolve() or target.is_symlink():
                raise ValueError("原文文件路径异常")
            def inspect(content):
                if sha256(content).digest() in seen_files:
                    raise ValueError("与已取得原文重复")
                inspect_pdf(content, python, stage_deadline)

            content, url = None, paper.get("source", "")
            if local is not None:
                content = local.read_bytes()
                inspect(content)
                directory.mkdir(parents=True, exist_ok=True)
                write_atomic(target, lambda dest: dest.write(content))
                for name in VERSIONS.values():
                    prior = local.with_name(name)
                    if valid_translation(prior) and not (directory / name).is_file():
                        copy_pdf(prior, directory / name)
            elif target.is_file():
                content = target.read_bytes()
                try:
                    inspect(content)
                except ValueError:
                    content = None
            if content is None and recovered_url:
                content = tool["download_pdf"](recovered_url, stage_deadline)
                inspect(content)
                if not pdf_matches_paper(pdf_first_pages(content, python, stage_deadline), paper):
                    raise ValueError("PDF 内容与论文题名或 DOI 不一致")
                url = recovered_url
                directory.mkdir(parents=True, exist_ok=True)
                write_atomic(target, lambda dest: dest.write(content))
            elif content is None:
                content, url = tool["download_open_pdf"](paper, stage_deadline, inspect)
                directory.mkdir(parents=True, exist_ok=True)
                write_atomic(target, lambda dest: dest.write(content))
            meta = {k: paper[k] for k in ("title", "doi", "date")}
            if reviewed and key in matches:
                meta["research_matches"] = matches[key]
            if url:
                meta["source"] = url
            if recovered_url:
                meta["recovery"] = "model"
            metadata = directory / "文献信息.json"
            if not url and metadata.is_file():
                previous = paper_metadata(target, folder)
                if previous.get("source"):
                    meta["source"] = previous["source"]
            write_atomic(metadata, lambda dest: dest.write(json.dumps(meta, ensure_ascii=False).encode("utf-8")))
            refs.append(str(target))
            seen_ids.add(key)
            seen_files.add(sha256(content).digest())
            seen_titles.add(title)
            if doi:
                seen_dois.add(doi)
            outcome = ("沿用原文" if local is not None
                       else "模型兜底保存原文" if recovered_url else "已保存原文")
        except ValueError as error:
            outcome = str(error)
            if local is None and recovered_url is None:
                failures.append({
                    "paper_id": key,
                    "title": paper.get("title") or "",
                    "doi": paper.get("doi") or "",
                    "authors": (paper.get("authors") or [])[:8],
                    "date": paper.get("date") or "",
                    "abstract": (paper.get("abstract") or "")[:900],
                    "landing": (tool["source_url"](paper) if "source_url" in tool else paper.get("link") or ""),
                    "reason": outcome,
                    "title_key": title,
                    "paper": paper,
                })
        except (OSError, RuntimeError):
            outcome = "无法写入工作区"
        lines.append(f"- {outcome} · {markdown_text(paper['title'])}")

    def recover():
        saved_keys = {Path(ref).parent.name for ref in refs}
        pending = [
            failure for failure in failures
            if failure["paper_id"] not in saved_keys
            and (not failure["doi"] or failure["doi"] not in seen_dois)
            and failure["title_key"] not in seen_titles
        ]
        if not pending or not fallback_prompt or time.monotonic() >= deadline:
            return 0, ""
        payload = {
            "input": state.get("input", ""),
            "failures": [{
                name: failure[name] for name in
                ("paper_id", "title", "doi", "authors", "date", "abstract", "landing", "reason")
            } for failure in pending],
        }
        remaining = max(0, deadline - time.monotonic())
        minutes = max(1, min(5, int((remaining + 59.999) // 60)))
        agent_id = fallback_agent or node.get("agentId") or "codex"
        try:
            update = context.agent(
                agent_id, fallback_prompt, "download_recovery", payload,
                ["input", "failures"], cwd=context.request["runDirectory"], timeout=minutes,
            )
        except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError):
            return 0, "模型兜底未完成。"
        items = decoded_json((update or {}).get("download_recovery", ""), [])
        if isinstance(items, dict):
            items = items.get("results") or items.get("items") or []
        if not isinstance(items, list):
            return 0, "模型兜底没有返回有效结果。"
        recovered = 0
        rejected = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            paper_id = str(item.get("paper_id") or item.get("id") or item.get("work_id") or "")
            match = next((failure for failure in pending if failure["paper_id"] == paper_id), None)
            if match is None:
                continue
            url = item.get("pdf_url") or item.get("url") or ""
            if item.get("found") is False or not url:
                rejected += 1
                continue
            before = len(refs)
            variants = tool.get("pdf_url_variants", lambda value: [value])
            for candidate_url in variants(str(url)):
                save(match["paper"], recovered_url=candidate_url, stage_deadline=deadline)
                if len(refs) > before:
                    break
            if len(refs) > before:
                recovered += 1
            else:
                rejected += 1
        if recovered:
            return recovered, ""
        if rejected:
            return 0, "模型兜底返回的地址未通过 PDF 或题名校验。"
        return 0, "模型兜底没有找到可用的开放全文。"

    def collect(queue, stage_deadline=direct_deadline):
        for paper in queue:
            if len(refs) >= goal or time.monotonic() >= stage_deadline:
                break
            save(paper, stage_deadline=stage_deadline)

    for seed in state.get("reuse_papers", []):
        if len(refs) >= goal or time.monotonic() >= direct_deadline:
            break
        try:
            source = workspace_pdf(seed["path"], context, default_workspace)
            archive = source.parents[2]
            if (archive.parent != folder.parent or archive == folder or source.name != "原文.pdf"
                    or source.parent.parent.name != "论文" or not tool["valid_paper_id"](source.parent.name)):
                raise ValueError("复用原文须来自当前工作区的旧文献研究归档")
            info = paper_metadata(source, archive)
            if not info["title"] or info["title"] == source.stem:
                raise ValueError("复用原文缺少文献信息")
            if info.get("date") and info["date"] != seed["date"]:
                raise ValueError("复用原文的发表日期与归档不一致")
            doi = tool["normalized_doi"](info["doi"])
            current = next((paper for paper in papers if paper["id"] == source.parent.name
                            or (doi and paper["doi"] == doi)), {})
            key = current.get("id", source.parent.name)
            if reviewed and key not in matches:
                raise ValueError("复用原文未通过本轮批准范围的相关性筛选")
            save({**current, **info, "id": key, "date": seed["date"],
                  "source": info.get("source", "")}, local=source)
        except (KeyError, TypeError, IndexError, OSError, ValueError, RuntimeError) as error:
            lines.append("- 未复用一篇原文 · " + (str(error) if type(error) is ValueError else "输入路径或日期无效"))
    collect(papers)
    if failures and len(refs) < goal and time.monotonic() < deadline:
        recovered, issue = recover()
        if recovered:
            lines.append(f"- 模型兜底新增 {recovered} 篇原文。")
        elif issue:
            lines.append(f"- {issue}")
    if not reviewed and len(refs) < goal and time.monotonic() < deadline:
        extra, issue = reserve_papers({**state, "publication_range": window}, context, tool, command, node,
                                      rewrite_prompt, set(p["id"] for p in state["candidates"]) | seen_ids)
        collect(extra, deadline)
        if issue:
            lines.append(issue)
    if time.monotonic() >= deadline:
        lines.append("达到全文下载时限，未继续尝试余下候选。")
    if state["failed_queries"] or state.get("search_timed_out"):
        lines.append("部分检索未完成。")
        if reviewed:
            lines.extend("- 未完成检索 · " + markdown_text(query) for query in state["failed_queries"])
    lines.extend(tool["search_summary"](state.get("search_attempts", [])))
    shortfall = goal - len(refs)
    title = f"目标 {goal} 篇，已保存 {len(refs)} 篇有效原文。" + (f"未达标，缺 {shortfall} 篇。" if shortfall else "已达标。")
    return {"downloaded_refs": refs, "publication_range": window,
            "output": "\n".join([title, *([note] if note else []), *lines])}


def resolve_local(state, context, default_workspace):
    values = list(dict.fromkeys(line.strip().strip('"') for line in state["input"].splitlines() if line.strip()))
    if not values:
        raise ValueError("请每行填写一个 PDF 路径。")
    folder = output_folder(context, default_workspace)
    found, errors = {}, []
    for value in values:
        try:
            source = workspace_pdf(value, context, default_workspace)
            key = sha256(str(source).encode("utf-8")).hexdigest()[:20]
            previous = source.parents[2] if len(source.parents) > 2 else None
            from_research = (
                previous is not None and previous.parent == folder.parent
                and source.parent.parent.name == "论文" and source.name == "原文.pdf"
            )
            info = paper_metadata(source, previous if from_research else folder)
            prior_versions = [
                name for name in VERSIONS.values() if valid_translation(source.with_name(name))
            ] if from_research and previous != folder else []
            if len(prior_versions) == len(VERSIONS):
                found[key] = {"key": key, "path": str(source), **info, "already_archived": True}
                continue
            if not (source.is_relative_to((folder / "论文").resolve()) and source.name == "原文.pdf"):
                destination = folder / "论文" / key
                destination.resolve().relative_to(folder.resolve())
                destination.mkdir(parents=True, exist_ok=True)
                copy_pdf(source, destination / "原文.pdf")
                for name in prior_versions:
                    target = destination / name
                    if not target.is_file():
                        copy_pdf(source.with_name(name), target)
                source = destination / "原文.pdf"
            found[key] = {"key": key, "path": str(source), **info}
        except (OSError, ValueError, RuntimeError):
            errors.append(f"{value} · 无法读取工作区 PDF。")
    return {"papers": list(found.values()), "lookup_errors": errors}


def translate_local_slot(state, context, recipe, command, bridge, index):
    if index >= len(state["papers"]):
        return {}
    paper = state["papers"][index]
    return {"paper_results": {paper["key"]: translate_local_paper(paper, context, recipe, command, bridge)}}


def claim_local_paper(state, context):
    claims = Path(context.request["runDirectory"]) / "paper-translation-claims"
    claims.mkdir(parents=True, exist_ok=True)
    for paper in state["papers"]:
        marker = claims / f"{paper['key']}.claim"
        try:
            descriptor = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            continue
        os.close(descriptor)
        return paper
    return None


def translate_local_paper(paper, context, recipe, command, bridge):
    source = Path(paper["path"])
    scratch = Path(context.request["runDirectory"]) / f"paper-{paper['key']}"
    result = {"files": {}, "error": ""}
    try:
        missing = {mode for mode, filename in VERSIONS.items() if not source.with_name(filename).is_file()}
        if missing:
            result["files"] = recipe["translate_fragments"](
                source, scratch, context, command, bridge, missing, paper_key=paper["key"],
            )
    except (ValueError, RuntimeError) as error:
        result["error"] = str(error)
    except OSError:
        result["error"] = "读取原文或生成译稿失败"
    return result


def archive_local_paper(paper, result):
    source = Path(paper["path"])
    for mode, filename in VERSIONS.items():
        file = result["files"].get(mode)
        target = source.with_name(filename)
        if file and not target.is_file():
            try:
                copy_pdf(Path(file), target)
            except (OSError, ValueError):
                result = {**result, "error": "译稿写入工作区失败"}
    missing = [name for name in VERSIONS.values() if not source.with_name(name).is_file()]
    if missing:
        return False, f"- {paper['title']} · {result['error'] or '缺少译稿'}（{'、'.join(missing)}）"
    return True, f"- {paper['title']} · 已保存两种译稿"


def translation_summary(results, lookup_errors):
    saved = sum(ok for ok, _ in results)
    return {"output": "\n".join([f"已保存双版本 {saved} 篇。", *(note for _, note in results), *lookup_errors])}


def archive_local(state):
    results = []
    for paper in state["papers"]:
        result = state["paper_results"].get(paper["key"], {"files": {}, "error": "未收到译稿"})
        results.append(archive_local_paper(paper, result))
    return translation_summary(results, state["lookup_errors"])


def translate_local_queue(state, context, recipe, command, bridge):
    def translate(paper, worker_context):
        if paper.get("already_archived"):
            return True, f"- {paper['title']} · 沿用已有两种译稿"
        result = worker_context.run(translate_local_paper, paper, context, recipe, command, bridge)
        return archive_local_paper(paper, result)

    papers = state["papers"]
    # Each worker saves its outputs before it takes the next queued paper.
    with ThreadPoolExecutor(max_workers=recipe["CONCURRENCY"]) as pool:
        results = list(pool.map(translate, papers, (copy_context() for _ in papers)))
    if papers and not any(ok for ok, _ in results):
        notes = "\n".join(note for _, note in results)
        raise RuntimeError(f"论文翻译失败，{len(papers)} 篇均未生成可保存的双版本译稿。\n{notes}")
    return translation_summary(results, state["lookup_errors"])


def translate_local_worker(state, context, recipe, command, bridge, slot):
    results = {}
    while True:
        paper = claim_local_paper(state, context)
        if paper is None:
            break
        if paper.get("already_archived"):
            result = {"files": {}, "error": "", "archived": True}
        else:
            result = translate_local_paper(paper, context, recipe, command, bridge)
            saved, _ = archive_local_paper(paper, result)
            result = {**result, "archived": saved}
        results[paper["key"]] = result
    return {"paper_results": results}


def prepare_local(state, context, default_workspace):
    values = [*state["downloaded_refs"], *state.get("zotero_refs", "").splitlines()]
    folder = output_folder(context, default_workspace)
    papers, issues, seen = [], [], set()
    for value in dict.fromkeys(v.strip().strip('"') for v in values if v.strip()):
        try:
            source = workspace_pdf(value, context, default_workspace)
            if source in seen:
                continue
            info = paper_metadata(source, folder)
            try:
                link = quote(Path(relpath(source, folder)).as_posix())
            except ValueError:
                link = source.as_uri()
            seen.add(source)
            key = f"P{len(papers)+1}"
            papers.append({"id": key, "key": key, "path": str(source), "link": link, **info})
            if len(papers) == 30:
                break
        except (OSError, ValueError, RuntimeError):
            issues.append({"reference": value, "reason": "工作区原文 PDF 无法读取。"})
    return {"paper_queue": papers, "paper_issues": issues}


def list_local_papers(state, context, default_workspace):
    folder = output_folder(context, default_workspace)
    papers, issues = [], []
    for ref in dict.fromkeys(state["downloaded_refs"]):
        try:
            source = workspace_pdf(ref, context, default_workspace)
            title = paper_metadata(source, folder)["title"]
            files = []
            for label, file in [("原文", source), *((Path(name).stem, source.with_name(name)) for name in VERSIONS.values())]:
                target = file.resolve()
                if target.parent == source.parent and target.is_file() and (
                    target.is_relative_to(folder.resolve()) or research_archive_pdf(target, folder, {"原文.pdf", *VERSIONS.values()})
                ):
                    files.append({"label": label, "path": Path(relpath(target, folder)).as_posix()})
                else:
                    issues.append(f"{title} · 本轮未取得{label}。")
            papers.append({"title": title, "files": files})
        except (OSError, ValueError, RuntimeError):
            issues.append("本轮有一份原文无法读取。")
    result = {"paper_files": papers, "paper_file_issues": issues}
    if (plan := state.get("proposed_search")) and (window := state.get("publication_range")):
        result["proposed_search"] = {**plan, "publication_range": window}
    return result


def collect_pdfs(refs, folder, zotero, common, translation):
    papers, issues, seen = [], [], set()
    for reference in dict.fromkeys(refs):
        try:
            record, original = translation["find_record"](zotero, common, reference)
            key = record["key"]
            if not re.fullmatch(r"[A-Z0-9]{8}", key):
                raise ValueError("无法识别 Zotero 条目编号。")
            if key in seen:
                continue
            title = record["data"]["title"]
            attachments = translation["pdf_children"](zotero, key)
        except (OSError, RuntimeError, ValueError):
            issues.append(f"{reference} · 无法读取 Zotero 条目或附件。")
            continue
        seen.add(key)
        paper_dir = folder / "论文" / key
        paper_dir.resolve().relative_to(folder.resolve())
        selected = {"原文": original}
        for title_variant in common["TRANSLATIONS"].values():
            child = next((a for a in attachments if a["data"]["title"] == title_variant), None)
            selected[title_variant] = child["key"] if child else None
        files = []
        for label, attachment in selected.items():
            try:
                if label == "原文":
                    source = translation["attachment_path"](zotero, {"attachment": original}, attachments, common["TRANSLATIONS"])
                elif attachment:
                    source = translation["local_pdf_path"](zotero, attachment)
                else:
                    issues.append(f"{title} · Zotero 中暂无{label}。")
                    continue
                paper_dir.mkdir(parents=True, exist_ok=True)
                target = paper_dir / f"{label}.pdf"
                copy_pdf(source, target)
                files.append({"label": label, "path": target.relative_to(folder).as_posix()})
            except (OSError, RuntimeError, ValueError):
                issues.append(f"{title} · {label} PDF 无法读取或写入工作区。")
        if files:
            papers.append({"title": title, "files": files})
    return {"paper_files": papers, "paper_file_issues": issues}


def export_papers(state, context, default_workspace, download_script, translation_script):
    refs = state["downloaded_refs"]
    if not refs:
        return {"paper_files": [], "paper_file_issues": []}
    folder = output_folder(context, default_workspace)
    common = run_path(download_script)
    translation = run_path(translation_script)
    try:
        zotero = common["Zotero"](Path(download_script).parent)
    except (OSError, RuntimeError):
        return {"paper_files": [], "paper_file_issues": ["无法连接 Zotero，未能把本轮 PDF 保存到工作区。"]}
    return collect_pdfs(refs, folder, zotero, common, translation)


def markdown_text(text):
    return re.sub(r"([\\`*_\[\]<>])", r"\\\1", " ".join(text.split()))


def paper_files_report(state, folder):
    if state.get("paper_files") or state.get("paper_file_issues"):
        lines = ["## 本轮论文文件"]
        for paper in state.get("paper_files", []):
            links = []
            for file in paper["files"]:
                target = (folder / file["path"]).resolve()
                if target.is_file() and (target.is_relative_to(folder.resolve())
                                         or research_archive_pdf(target, folder, {"原文.pdf", *VERSIONS.values()})):
                    links.append(f"[{file['label']}]({quote(Path(relpath(target, folder)).as_posix())})")
            lines.append(f"- {markdown_text(paper['title'])} · " + ("、".join(links) or "无可打开的文件"))
        if state.get("paper_file_issues"):
            lines.extend(["", "附件导出情况", *[f"- {markdown_text(issue)}" for issue in state["paper_file_issues"]]])
        return "\n".join(lines)
    return "## 本轮论文文件\n\n本轮没有可列出的论文或译稿。"


def report_with_date(text, window):
    if not window:
        return text
    return text.replace("## 逐篇论文分析\n", f"## 逐篇论文分析\n\n发表日期范围 {window['start']} 至 {window['end']}。\n", 1)


def export_report(state, context, default_workspace, include_details=True):
    folder = output_folder(context, default_workspace)
    if sections := state.get("report_sections"):
        manifest = {}
        if state.get("downloaded_refs"):
            local = list_local_papers(state, context, default_workspace)
            manifest = {key: local[key] for key in ("paper_files", "paper_file_issues")}
        library = paper_files_report({**state, **manifest}, folder)
        if processing := state.get("processing_summary", "").strip():
            library += "\n\n## 检索、下载和翻译记录\n\n" + processing
        contents = {
            "研究结论.md": sections["conclusion"],
            "逐篇论文分析.md": report_with_date(sections["analysis"], state.get("publication_range")),
            "新颖性核查.md": sections["novelty"],
            "论文与译稿清单.md": library,
        }
        index = "\n".join(f"- [{name}]({quote(name)})" for name in contents if name != "研究结论.md")
        contents["研究结论.md"] += "\n\n## 相关文件\n\n" + index
        for name, content in contents.items():
            write_atomic(folder / name, lambda dest: dest.write((content.strip() + "\n").encode("utf-8")))
        return {**manifest, "report_path": str(folder / "研究结论.md"), "report_files": list(contents),
                "output": "文献研究已完成，已生成 4 份结果文件。请在任务执行详情中打开。"}
    text = report_with_date(state["output"].rstrip(), state.get("publication_range"))
    if include_details and (state["paper_files"] or state["paper_file_issues"]):
        text += "\n\n" + paper_files_report(state, folder)
    processing = state.get("processing_summary", "").strip()
    if include_details and processing and processing not in text and state.get("downloaded_refs"):
        text = "\n\n".join(filter(None, [text, "## 检索、下载和翻译记录\n\n" + processing]))
    report = folder / "研究报告.md"
    write_atomic(report, lambda dest: dest.write((text + "\n").encode("utf-8")))
    return {"report_path": str(report), "output": text}
