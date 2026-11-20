"""Translate up to five Zotero papers in parallel and store both PDF versions."""

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode, urlsplit
from urllib.request import url2pathname


CONCURRENCY = 5


def find_record(zotero, common, reference):
    doi = common["normalized_doi"](reference)
    if doi:
        query = urlencode({"q": doi, "qmode": "everything"})
        matches = [
            record for record in zotero.get(f"items/top?{query}")
            if common["normalized_doi"](record["data"].get("DOI") or "") == doi
        ]
        if len(matches) != 1:
            raise ValueError("此 DOI 无法唯一定位，请粘贴 Zotero 条目链接。")
        return matches[0], None
    link = urlsplit(reference)
    key = reference
    if link.scheme == "zotero" and link.netloc == "select":
        match = re.fullmatch(r"/library/items/([A-Z0-9]{8})/?", link.path)
        key = match[1] if match else ""
    if not re.fullmatch(r"[A-Z0-9]{8}", key):
        raise ValueError("请使用 DOI 或个人资料库的 Zotero 条目链接。")
    record = zotero.get(f"items/{key}")
    data = record["data"]
    parent = data.get("parentItem")
    if data.get("itemType") == "attachment" and parent and data.get("contentType") == "application/pdf":
        return zotero.get(f"items/{parent}"), key
    if data.get("itemType") in ("attachment", "note", "annotation"):
        raise ValueError("所选 Zotero 条目没有可翻译的原文。")
    return record, None


def resolve(state, common, folder):
    references = list(dict.fromkeys(line.strip() for line in state["input"].splitlines() if line.strip()))
    if not 1 <= len(references) <= CONCURRENCY:
        raise ValueError("每行填写一个 DOI 或 Zotero 条目链接，一次输入 1–5 篇。")
    zotero = common["Zotero"](folder)
    resolved, errors = {}, []
    for reference in references:
        try:
            record, attachment = find_record(zotero, common, reference)
            key = record["key"]
            if key not in resolved or attachment:
                resolved[key] = {"key": key, "title": record["data"]["title"], "attachment": attachment or ""}
        except (OSError, ValueError) as error:
            reason = str(error) if isinstance(error, ValueError) else "无法从 Zotero 读取该条目"
            errors.append(f"{reference} · {reason}")
    return {"papers": list(resolved.values()), "lookup_errors": errors}


def pdf_children(zotero, key):
    return [
        child for child in zotero.get(f"items/{key}/children")
        if child["data"].get("contentType") == "application/pdf"
    ]


def attachment_path(zotero, paper, attachments, translations):
    originals = [child for child in attachments if child["data"]["title"] not in translations.values()]
    if paper["attachment"]:
        originals = [child for child in originals if child["key"] == paper["attachment"]]
    else:
        preferred = [child for child in originals if child["data"]["title"] == "全文 PDF"]
        originals = preferred or originals
    if not originals:
        raise ValueError("没有原文 PDF，请先下载附件。")
    if len(originals) > 1:
        raise ValueError("有多份原文 PDF，请用要翻译的 PDF 附件链接。")
    _, location = zotero.request(f"users/0/items/{originals[0]['key']}/file/view/url")
    url = urlsplit(location.decode("utf-8").strip())
    if url.scheme != "file" or url.netloc:
        raise ValueError("此附件还未下载到本机。")
    return Path(url2pathname(url.path))


def translate_pdf(source, folder, command, job, missing, pages=None):
    copied = folder / "original.pdf"
    shutil.copyfile(source, copied)
    launcher = shlex.join([Path(job["node"]).as_posix(), Path(job["bridge"]).as_posix()])
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1", "AUTOLOOP_PAPER_HARNESS_JOB": json.dumps(job)}
    env.pop("ELECTRON_RUN_AS_NODE", None)
    flags = [f"--no-{kind}" for kind in ("mono", "dual") if kind not in missing]
    if pages:
        flags.extend(["--pages", pages, "--only-include-translated-page"])
    result = subprocess.run(
        [*command, str(copied), "--clitranslator", "--clitranslator-command", launcher,
         "--clitranslator-timeout", "180", "--lang-in", "en", "--lang-out", "zh-CN",
         "--watermark-output-mode", "no_watermark", "--qps", "1", "--pool-max-workers", "1",
         "--output", str(folder), *flags],
        cwd=folder, env=env, capture_output=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if Path(job["failures"]).exists():
        raise RuntimeError("DeepSeek Harness 有片段翻译失败。")
    if result.returncode:
        raise RuntimeError("PDF2zh 执行失败，请检查翻译组件和版面模型资源。")
    files = {}
    for file in folder.glob("*.pdf"):
        for mode in missing:
            if re.search(rf"[.-]{mode}[.-]", file.name):
                data = file.read_bytes()
                if data.startswith(b"%PDF-") and b"%%EOF" in data[-2048:]:
                    files[mode] = data
    return files


def translated_modes(attachments, translations):
    done = {child["data"]["title"] for child in attachments if child["data"].get("md5")}
    return {mode for mode, title in translations.items() if title in done}


def translate_paper(zotero, common, paper, request, command, agent, bridge):
    key = paper["key"]
    versions = common["TRANSLATIONS"]
    attachments = pdf_children(zotero, key)
    missing = versions.keys() - translated_modes(attachments, versions)
    results = {}
    if missing:
        source = attachment_path(zotero, paper, attachments, versions)
        with TemporaryDirectory(prefix=f"paper-{key}-", dir=request["runDirectory"]) as temporary:
            folder = Path(temporary)
            job = {
                "agent": agent, "core": request["core"], "node": request["node"], "bridge": bridge,
                "runtime": str(Path(sys.argv[0]).with_name("agent-call.mjs").resolve()),
                "cwd": str(folder), "failures": str(folder / "harness.failed"),
            }
            results = translate_pdf(source, folder, command, job, missing)
    with zotero.write_lock():
        attachments = pdf_children(zotero, key)
        done = translated_modes(attachments, versions)
        for mode, title in versions.items():
            if mode not in done and mode in results:
                pending = [child for child in attachments if child["data"]["title"] == title]
                zotero.pdf_attachment(key, title, f"{title}.pdf", results[mode], pending)
                done.add(mode)
        if not versions.keys() <= done:
            names = "、".join(title for mode, title in versions.items() if mode not in done)
            raise RuntimeError(f"缺少{names}，可重跑补齐。")
        common["classify_processed"](zotero, zotero.get(f"items/{key}"))
    return "已翻译" if missing else "已有双版本"


def batch(state, request, common, folder, command, bridge):
    papers = state["papers"]
    lookup_errors = state["lookup_errors"]
    agent = next((
        dict(item, access="read", timeout=2) for item in request["agents"]
        if item["id"] == "dsh" and item.get("enabled") and item.get("launch")
    ), None)
    if not agent:
        raise ValueError("请先在 Autoloop 的 Agent 设置中接入 DeepSeek Harness。")
    if papers:
        # Retrieve each document's files independently. Zotero writes share the lock in the download workflow.
        def run(paper):
            try:
                zotero = common["Zotero"](folder)
                return True, translate_paper(zotero, common, paper, request, command, agent, bridge)
            except (ValueError, RuntimeError) as error:
                return False, str(error)
            except OSError:
                return False, "读取原文或保存 Zotero 附件失败"

        with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
            results = list(pool.map(run, papers))
    else:
        results = []
    passed = sum(success for success, _ in results)
    failures = len(lookup_errors) + len(results) - passed
    summary = [f"论文翻译完成 {passed} 篇，待处理 {failures} 篇。", ""]
    summary.extend(f"- {outcome} · {paper['title']}" for paper, (_, outcome) in zip(papers, results))
    summary.extend(f"- 未定位 · {error}" for error in lookup_errors)
    return {"output": "\n".join(summary)}
