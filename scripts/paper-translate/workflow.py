"""Translate Zotero papers through eight asynchronous slots and store both PDF versions."""

import json
import os
import re
import shlex
import shutil
import subprocess
from contextlib import contextmanager, suppress
from contextvars import copy_context
from hmac import compare_digest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from secrets import token_urlsafe
from threading import Thread
from urllib.parse import urlencode, urlsplit
from urllib.request import url2pathname


CONCURRENCY = 8
MAX_PAPERS = 40

# Each PDF fragment is one Agent turn. Keep the Agent limit below the worker
# timeout so the Agent fails first and leaves its real error in harness.failed.
# pdf2zh_next rejects --clitranslator-timeout above 300 seconds, so the worker
# limit cannot go higher even though a slow fragment could use more time.
SEGMENT_AGENT_TIMEOUT_MINUTES = 4
SEGMENT_WORKER_TIMEOUT_SECONDS = 5 * 60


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
    if not 1 <= len(references) <= MAX_PAPERS:
        raise ValueError("每行填写一个 DOI 或 Zotero 条目链接，一次输入 1–40 篇。")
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
    return local_pdf_path(zotero, originals[0]["key"])


def local_pdf_path(zotero, key):
    _, location = zotero.request(f"users/0/items/{key}/file/view/url")
    url = urlsplit(location.decode("utf-8").strip())
    if url.scheme != "file" or url.netloc:
        raise ValueError("此附件还未下载到本机。")
    return Path(url2pathname(url.path))


@contextmanager
def segment_endpoint(translate, folder):
    token = token_urlsafe(32)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != "/translate" or not compare_digest(self.headers.get("Authorization", ""), f"Bearer {token}"):
                self.send_error(403)
                return
            length = self.headers.get("Content-Length", "")
            if not length.isascii() or not length.isdigit() or len(length) > 5:
                self.send_error(400)
                return
            length = int(length)
            if not 0 < length <= 96000:
                self.send_error(400)
                return
            try:
                raw = self.rfile.read(length).decode("utf-8")
                if len(raw) > 24000:
                    raise ValueError("论文片段超过单次输入限制。")
                text = translate(raw).encode("utf-8")
            except Exception:
                self.send_error(502)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(text)))
            self.end_headers()
            self.wfile.write(text)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            yield {
                "url": f"http://127.0.0.1:{server.server_port}/translate",
                "token": token, "failures": str(folder / "harness.failed"),
            }
        finally:
            server.shutdown()
            thread.join()


def translate_pdf(source, folder, command, node_executable, bridge, translate, missing):
    copied = folder / "original.pdf"
    if not copied.exists():
        shutil.copyfile(source, copied)
    launcher = shlex.join([Path(node_executable).as_posix(), Path(bridge).as_posix()])
    flags = [f"--no-{kind}" for kind in ("mono", "dual") if kind not in missing]
    with segment_endpoint(translate, folder) as job:
        Path(job["failures"]).unlink(missing_ok=True)
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1",
               "AUTOLOOP_PAPER_SEGMENT": json.dumps(job)}
        env.pop("ELECTRON_RUN_AS_NODE", None)
        result = subprocess.run(
            [*command, str(copied), "--clitranslator", "--clitranslator-command", launcher,
             "--clitranslator-timeout", str(SEGMENT_WORKER_TIMEOUT_SECONDS), "--lang-in", "en", "--lang-out", "zh-CN",
             "--watermark-output-mode", "no_watermark", "--qps", "1", "--pool-max-workers", "1",
             "--output", str(folder), *flags],
            cwd=folder, env=env, capture_output=True, encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    if (folder / "harness.failed").exists():
        raise RuntimeError("DeepSeek Harness 有片段翻译失败。")
    if result.returncode:
        raise RuntimeError("PDF2zh 执行失败，请检查翻译组件和版面模型资源。")
    files = {}
    for file in folder.glob("*.pdf"):
        for mode in missing:
            if re.search(rf"[.-]{mode}[.-]", file.name):
                with file.open("rb") as stream:
                    if stream.read(5) == b"%PDF-":
                        stream.seek(max(0, file.stat().st_size - 2048))
                        if b"%%EOF" in stream.read():
                            files[mode] = str(file)
    return files


def translated_modes(attachments, translations):
    done = {child["data"]["title"] for child in attachments if child["data"].get("md5")}
    return {mode for mode, title in translations.items() if title in done}


def translate_fragments(source, scratch, context, command, bridge, missing, *, paper_key=None):
    scratch.mkdir(exist_ok=True)
    node = context.nodes[context.current_node.get()]
    callback_context = copy_context()

    def fragment(text):
        data = {"segment": text}
        if paper_key is not None:
            # Keep simultaneous translations of identical segments in separate agent caches.
            data["paper_id"] = paper_key
        outcome = callback_context.run(
            context.agent, node["agentId"], node["prompt"], "paper_segment",
            data, list(data), context_key="", cwd=str(scratch), timeout=SEGMENT_AGENT_TIMEOUT_MINUTES,
        )
        return outcome["paper_segment"]

    return translate_pdf(source, scratch, command, context.request["node"], bridge, fragment, missing)


def translate_slot(state, context, common, folder, command, bridge, index):
    if index >= len(state["papers"]):
        return {}
    paper = state["papers"][index]
    key = paper["key"]
    result = {"files": {}, "error": ""}
    try:
        zotero = common["Zotero"](folder)
        versions = common["TRANSLATIONS"]
        attachments = pdf_children(zotero, key)
        missing = versions.keys() - translated_modes(attachments, versions)
        if missing:
            source = attachment_path(zotero, paper, attachments, versions)
            scratch = Path(context.request["runDirectory"]) / f"paper-{key}"
            result["files"] = translate_fragments(source, scratch, context, command, bridge, missing)
    except (ValueError, RuntimeError) as error:
        result["error"] = str(error)
    except OSError:
        result["error"] = "读取原文或保存译稿失败"
    return {"paper_results": {key: result}}


def translate_worker(state, context, common, folder, command, bridge, slot):
    claims = Path(context.request["runDirectory"]) / "paper-translation-claims"
    claims.mkdir(parents=True, exist_ok=True)
    results = {}
    for index, paper in enumerate(state["papers"]):
        marker = claims / f"{paper['key']}.claim"
        try:
            descriptor = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            continue
        os.close(descriptor)
        results.update(translate_slot(state, context, common, folder, command, bridge, index)["paper_results"])
    return {"paper_results": results}


def archive_paper(zotero, common, key, results):
    versions = common["TRANSLATIONS"]
    with zotero.write_lock():
        attachments = pdf_children(zotero, key)
        done = translated_modes(attachments, versions)
        was_complete = versions.keys() <= done
        for mode, title in versions.items():
            if mode not in done and mode in results:
                pending = [child for child in attachments if child["data"]["title"] == title]
                zotero.pdf_attachment(key, title, f"{title}.pdf", Path(results[mode]).read_bytes(), pending)
                done.add(mode)
        if not versions.keys() <= done:
            names = "、".join(title for mode, title in versions.items() if mode not in done)
            raise RuntimeError(f"缺少{names}，可重跑补齐。")
        common["classify_processed"](zotero, zotero.get(f"items/{key}"))
    if results:
        scratch = Path(next(iter(results.values()))).parent
        for file in [*(Path(file) for file in results.values()), scratch / "original.pdf"]:
            with suppress(OSError):
                file.unlink(missing_ok=True)
    return "已有双版本" if was_complete else "已翻译"


def archive(state, common, folder):
    papers = state["papers"]
    lookup_errors = state["lookup_errors"]
    results = []
    if papers:
        zotero = common["Zotero"](folder)
        for paper in papers:
            result = state["paper_results"].get(paper["key"], {"files": {}, "error": "未收到译稿"})
            if result["error"]:
                results.append((False, result["error"]))
                continue
            try:
                results.append((True, archive_paper(zotero, common, paper["key"], result["files"])))
            except (ValueError, RuntimeError) as error:
                results.append((False, str(error)))
            except OSError:
                results.append((False, "保存 Zotero 附件失败"))
    passed = sum(success for success, _ in results)
    failures = len(lookup_errors) + len(results) - passed
    summary = [f"论文翻译完成 {passed} 篇，待处理 {failures} 篇。", ""]
    summary.extend(f"- {outcome} · {paper['title']}" for paper, (_, outcome) in zip(papers, results))
    summary.extend(f"- 未定位 · {error}" for error in lookup_errors)
    return {"output": "\n".join(summary)}
