"""Export the PDFs acquired for this run beside its Markdown report."""

import re
import json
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


VERSIONS = {"mono": "中文版.pdf", "dual": "中英对照版.pdf"}


def workspace_pdf(value, context, default_workspace):
    folder = output_folder(context, default_workspace)
    workspace = Path(context.request["cwd"]).resolve()
    source = (workspace / value).resolve()
    if not (source.is_relative_to(workspace) or source.is_relative_to(folder.resolve())):
        raise ValueError("请使用工作区内的 PDF 文件。")
    if source.suffix.lower() != ".pdf" or not source.is_file():
        raise ValueError("工作区内找不到指定的 PDF。")
    return source


def paper_metadata(source, folder):
    if source.is_relative_to((folder / "论文").resolve()) and source.name == "原文.pdf":
        metadata = source.with_name("文献信息.json")
        if metadata.is_file() and metadata.resolve().parent == source.parent and metadata.stat().st_size <= 10_000:
            try:
                data = json.loads(metadata.read_text(encoding="utf-8"))
                if isinstance(data, dict) and all(isinstance(data.get(key), str) for key in ("title", "doi")):
                    return {key: data[key] for key in ("title", "doi")}
            except (OSError, ValueError):
                pass
    return {"title": source.stem, "doi": ""}


def download_to_workspace(state, context, default_workspace, tool):
    papers = tool["selected_papers"](state)
    if not papers:
        note = state.get("search_note") or "没有找到符合研究方向的论文。"
        if state.get("search_timed_out") or state["failed_queries"]:
            note = "部分检索未完成。\n" + note
        return {"downloaded_refs": [], "output": note}
    folder = output_folder(context, default_workspace)
    refs, lines = [], []
    for paper in papers:
        key = paper["id"]
        if not re.fullmatch(r"W[0-9]+", key):
            continue
        directory = folder / "论文" / key
        target = directory / "原文.pdf"
        try:
            directory.resolve().relative_to(folder.resolve())
            if not target.is_file():
                if not paper["pdf_url"]:
                    raise ValueError("缺少开放 PDF")
                content = tool["download_pdf"](paper["pdf_url"])
                directory.mkdir(parents=True, exist_ok=True)
                write_atomic(target, lambda dest: dest.write(content))
            if target.resolve().parent != directory.resolve():
                raise ValueError("原文文件路径异常")
            meta = {k: paper[k] for k in ("title", "doi")}
            write_atomic(directory / "文献信息.json", lambda dest: dest.write(json.dumps(meta, ensure_ascii=False).encode("utf-8")))
            refs.append(str(target))
            outcome = "已保存原文"
        except ValueError as error:
            outcome = str(error)
        except (OSError, RuntimeError):
            outcome = "无法写入工作区"
        lines.append(f"- {outcome} · {markdown_text(paper['title'])}")
    title = f"已保存 {len(refs)} 篇原文，{len(papers)-len(refs)} 篇未取得 PDF。"
    if state["failed_queries"] or state.get("search_timed_out"):
        title += " 部分检索未完成。"
    return {"downloaded_refs": refs, "output": "\n".join([title, *lines])}


def resolve_local(state, context, default_workspace):
    values = list(dict.fromkeys(line.strip().strip('"') for line in state["input"].splitlines() if line.strip()))
    if not 1 <= len(values) <= 5:
        raise ValueError("每行填写一个 PDF 路径，一次输入 1–5 篇。")
    folder = output_folder(context, default_workspace)
    found, errors = {}, []
    for value in values:
        try:
            source = workspace_pdf(value, context, default_workspace)
            key = sha256(str(source).encode("utf-8")).hexdigest()[:20]
            info = paper_metadata(source, folder)
            if not (source.is_relative_to((folder / "论文").resolve()) and source.name == "原文.pdf"):
                destination = folder / "论文" / key
                destination.resolve().relative_to(folder.resolve())
                destination.mkdir(parents=True, exist_ok=True)
                copy_pdf(source, destination / "原文.pdf")
                source = destination / "原文.pdf"
            found[key] = {"key": key, "path": str(source), **info}
        except (OSError, ValueError, RuntimeError):
            errors.append(f"{value} · 无法读取工作区 PDF。")
    return {"papers": list(found.values()), "lookup_errors": errors}


def translate_local_slot(state, context, recipe, command, bridge, index):
    if index >= len(state["papers"]):
        return {}
    paper = state["papers"][index]
    source = Path(paper["path"])
    scratch = Path(context.request["runDirectory"]) / f"paper-{paper['key']}"
    result = {"files": {}, "error": ""}
    try:
        missing = {mode for mode, filename in VERSIONS.items() if not source.with_name(filename).is_file()}
        if missing:
            result["files"] = recipe["translate_fragments"](source, scratch, context, command, bridge, missing)
    except (ValueError, RuntimeError) as error:
        result["error"] = str(error)
    except OSError:
        result["error"] = "读取原文或生成译稿失败"
    return {"paper_results": {paper["key"]: result}}


def archive_local(state):
    saved, notes = 0, []
    for paper in state["papers"]:
        result = state["paper_results"].get(paper["key"], {"files": {}, "error": "未收到译稿"})
        source = Path(paper["path"])
        for mode, file in result["files"].items():
            if mode in VERSIONS:
                try:
                    copy_pdf(Path(file), source.with_name(VERSIONS[mode]))
                except (OSError, ValueError):
                    result = {**result, "error": "译稿写入工作区失败"}
        missing = [filename for filename in VERSIONS.values() if not source.with_name(filename).is_file()]
        if missing:
            notes.append(f"- {paper['title']} · {result['error'] or '缺少译稿'}（{'、'.join(missing)}）")
        else:
            saved += 1
            notes.append(f"- {paper['title']} · 已保存两种译稿")
    return {"output": "\n".join([f"已保存双版本 {saved} 篇。", *notes, *state["lookup_errors"]])}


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
                if file.is_file() and file.resolve().is_relative_to(folder.resolve()):
                    files.append({"label": label, "path": file.relative_to(folder).as_posix()})
                else:
                    issues.append(f"{title} · 本轮未取得{label}。")
            papers.append({"title": title, "files": files})
        except (OSError, ValueError, RuntimeError):
            issues.append("本轮有一份原文无法读取。")
    return {"paper_files": papers, "paper_file_issues": issues}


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


def export_report(state, context, default_workspace):
    folder = output_folder(context, default_workspace)
    text = state["output"].rstrip()
    if state["paper_files"] or state["paper_file_issues"]:
        lines = ["## 本轮论文文件"]
        for paper in state["paper_files"]:
            links = "、".join(f"[{file['label']}]({quote(file['path'])})" for file in paper["files"])
            lines.append(f"- {markdown_text(paper['title'])} · {links}")
        if state["paper_file_issues"]:
            lines.extend(["", "附件导出情况", *[f"- {markdown_text(issue)}" for issue in state["paper_file_issues"]]])
        text = "\n\n".join(filter(None, [text, "\n".join(lines)]))
    processing = state.get("processing_summary", "").strip()
    if processing and processing not in text and state.get("downloaded_refs"):
        text = "\n\n".join(filter(None, [text, "## 检索、下载和翻译记录\n\n" + processing]))
    report = folder / "研究报告.md"
    write_atomic(report, lambda dest: dest.write((text + "\n").encode("utf-8")))
    return {"report_path": str(report), "output": text}
