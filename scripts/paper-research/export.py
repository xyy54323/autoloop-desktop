"""Export the PDFs acquired for this run beside its Markdown report."""

import re
from pathlib import Path
from runpy import run_path
from shutil import copyfileobj
from tempfile import NamedTemporaryFile
from urllib.parse import quote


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
    report = folder / "研究报告.md"
    write_atomic(report, lambda dest: dest.write((text + "\n").encode("utf-8")))
    return {"report_path": str(report), "output": text}
