"""Find open papers and save their bibliographic records and PDFs in Zotero."""

import ctypes
import hashlib
import json
import msvcrt
import os
import re
import subprocess
import time
from ipaddress import ip_address
from pathlib import Path
from socket import getaddrinfo
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


def model_list(raw, label):
    raw = raw.strip()
    fence = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", raw, re.S | re.I)
    try:
        values = json.loads(fence[1] if fence else raw)
    except ValueError as error:
        raise ValueError(f"{label}需要返回 JSON 字符串数组。") from error
    if not isinstance(values, list) or not all(isinstance(value, str) for value in values):
        raise ValueError(f"{label}需要返回 JSON 字符串数组。")
    return values


def paper_identity(value):
    return re.sub(r"\W+", "", value.casefold())


def normalized_doi(value):
    value = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", value.strip(), flags=re.I)
    return value.casefold() if re.fullmatch(r"10\.\d{4,}/\S+", value) else ""


def source_url(paper):
    if paper["doi"]:
        return "https://doi.org/" + quote(paper["doi"], safe="/")
    return "https://openalex.org/" + paper["id"]


def search(state, command):
    queries = dict.fromkeys(" ".join(term.split()) for term in model_list(state["queries"], "检索词"))
    queries = [query for query in queries if 3 <= len(query) <= 160][:3]
    if not queries:
        raise ValueError("没有可用的检索词，请提供具体的研究方向。")
    candidates = {}
    seen_ids, seen_dois, failed = set(), set(), []
    for query in queries:
        try:
            result = subprocess.run(
                [*command, "search", "-s", "openalex", "-n", "12", "--", query],
                capture_output=True, check=True, timeout=40, encoding="utf-8",
                env={**os.environ, "PYTHONIOENCODING": "utf-8"},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            payload = json.loads(result.stdout)
            if payload.get("errors"):
                failed.append(query)
                continue
        except (OSError, ValueError, subprocess.SubprocessError):
            failed.append(query)
            continue
        for result_paper in payload["papers"]:
            paper_id = result_paper["paper_id"]
            title = result_paper["title"].strip()
            doi = normalized_doi(result_paper.get("doi") or "")
            if not title or not re.fullmatch(r"W\d+", paper_id) or paper_id in seen_ids or doi in seen_dois:
                continue
            seen_ids.add(paper_id)
            if doi:
                seen_dois.add(doi)
            authors = (result_paper.get("authors") or "").split("; ")
            key = (paper_identity(title), paper_identity(authors[0]))
            paper = {
                "id": paper_id, "title": title, "authors": authors[:60], "doi": doi,
                "date": (result_paper.get("published_date") or "")[:10],
                "abstract": (result_paper.get("abstract") or "")[:1400],
                "pdf_url": result_paper.get("pdf_url") or "",
            }
            previous = candidates.get(key)
            if previous is None or (bool(paper["pdf_url"]), bool(doi)) > (
                bool(previous["pdf_url"]), bool(previous["doi"])
            ):
                candidates[key] = paper
    if len(failed) == len(queries):
        raise RuntimeError("OpenAlex 文献检索失败，请检查本机网络、paper-search CLI 或接口限流后重试。")
    return {"candidates": list(candidates.values()), "failed_queries": failed}


def selected_papers(state):
    if not state["candidates"]:
        return []
    papers = {paper["id"]: paper for paper in state["candidates"]}
    selected = dict.fromkeys(model_list(state["selected_papers"], "论文筛选"))
    return [papers[paper_id] for paper_id in selected if paper_id in papers][:10]


def check_pdf_url(url):
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.port not in (None, 443):
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")
    if not all(ip_address(result[4][0]).is_global for result in getaddrinfo(parts.hostname, 443)):
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")


def download_pdf(url):
    limit = 50 * 1024 * 1024
    curl = Path(os.environ["SystemRoot"]) / "System32" / "curl.exe"
    with NamedTemporaryFile(suffix=".pdf", delete=False) as temporary:
        target = Path(temporary.name)
    try:
        for attempt in range(5):
            check_pdf_url(url)
            try:
                result = subprocess.run(
                    [str(curl), "-q", "--silent", "--show-error", "--proto", "=https",
                     "--max-time", "25", "--max-filesize", str(limit), "--output", str(target),
                     "--write-out", "%{http_code}\n%{redirect_url}", "--", url],
                    capture_output=True, timeout=30, check=True, encoding="utf-8", errors="replace",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except (OSError, subprocess.SubprocessError) as error:
                raise ValueError("PDF 下载失败，请检查来源、网络或文件大小（上限 50 MB）。") from error
            status, _, redirect = result.stdout.partition("\n")
            if status.startswith("3") and redirect:
                url = redirect
                continue
            if status != "200":
                raise ValueError(f"PDF 来源返回 HTTP {status}。")
            content = target.read_bytes()
            if not content.startswith(b"%PDF-") or b"%%EOF" not in content[-2048:]:
                raise ValueError("来源返回的内容无法识别为完整 PDF。")
            return content
        raise ValueError("PDF 链接重定向次数过多。")
    finally:
        target.unlink(missing_ok=True)


class DataBlob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


def protect_key(value, decrypt=False):
    crypt = ctypes.WinDLL("Crypt32", use_last_error=True)
    free = ctypes.WinDLL("Kernel32").LocalFree
    free.argtypes = [ctypes.c_void_p]
    free.restype = ctypes.c_void_p
    buffer = ctypes.create_string_buffer(value)
    source = DataBlob(len(value), ctypes.cast(buffer, ctypes.c_void_p))
    output = DataBlob()
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not function(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(output)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output.data, output.size)
    finally:
        free(output.data)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Zotero:
    base = "http://127.0.0.1:23119/api/"
    library = "users/0/"
    name = "论文下载"

    def __init__(self, folder):
        self.opener = build_opener(ProxyHandler({}), NoRedirect())
        try:
            headers, _ = self.request("")
        except HTTPError as error:
            if error.code == 403:
                raise RuntimeError("请在 Zotero 设置 → 高级中开启本地应用通信。") from None
            raise
        except URLError:
            raise RuntimeError("无法连接 Zotero，请打开 Zotero 桌面应用后重试。") from None
        self.server = headers.get("Zotero-Server-ID", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", self.server):
            raise RuntimeError("无法识别 Zotero 实例，请使用支持写入的 Zotero 10 或更新版本。")
        self.key_path = folder / f"zotero-{self.server}.key"
        try:
            self.key = protect_key(self.key_path.read_bytes(), decrypt=True).decode("utf-8")
        except (OSError, ValueError):
            self.key = None

    def request(self, route, data=None, headers=None, timeout=20):
        request = Request(self.base + route, data=data, headers=headers or {})
        with self.opener.open(request, timeout=timeout) as response:
            return response.headers, response.read()

    def authorize(self):
        try:
            _, result = self.request(
                "local/authorize", self.encode({"appName": "Autoloop 论文下载"}),
                {"Zotero-Server-ID": self.server, "Content-Type": "application/json"},
                timeout=150,
            )
        except HTTPError as error:
            if error.code == 403:
                raise RuntimeError("Zotero 未授予写入权限。") from None
            if error.code == 429:
                raise RuntimeError("Zotero 暂停接受新的授权请求，请稍后重试。") from None
            raise
        grant = json.loads(result)
        self.key = grant["key"]
        if grant.get("remember"):
            encrypted = protect_key(self.key.encode("utf-8"))
            with NamedTemporaryFile(dir=self.key_path.parent, delete=False) as temporary:
                temporary.write(encrypted)
            try:
                Path(temporary.name).replace(self.key_path)
            finally:
                Path(temporary.name).unlink(missing_ok=True)

    @staticmethod
    def encode(value):
        return json.dumps(value, ensure_ascii=False).encode("utf-8")

    def get(self, route):
        _, result = self.request(self.library + route, headers={"Zotero-Server-ID": self.server})
        return json.loads(result)

    def post(self, route, data, headers):
        for attempt in range(2):
            if not self.key:
                self.authorize()
            try:
                return self.request(self.library + route, data, {
                    **headers, "Zotero-Server-ID": self.server, "Zotero-API-Key": self.key,
                })[1]
            except HTTPError as error:
                if error.code != 401 or attempt:
                    raise
                self.key = None

    def create(self, route, payload):
        response = json.loads(self.post(route, self.encode([payload]), {"Content-Type": "application/json"}))
        item = response.get("successful", {}).get("0")
        if not item:
            failure = response.get("failed", {}).get("0", {})
            raise RuntimeError(f"Zotero 创建记录失败（{failure.get('code', '未知错误')}）。")
        return item["key"]

    def collection(self):
        matches = [
            record["key"] for record in self.get("collections/top")
            if record["data"]["name"] == self.name
        ]
        if len(matches) > 1:
            raise RuntimeError("Zotero 有多个同名的「论文下载」顶层集合，请先保留一个。")
        return matches[0] if matches else self.create("collections", {"name": self.name})

    def attach(self, key, content):
        checksum = hashlib.md5(content).hexdigest()
        route = f"items/{key}/file"
        parameters = {
            "md5": checksum, "filename": "全文.pdf", "filesize": len(content),
            "mtime": int(time.time() * 1000),
        }
        headers = {"Content-Type": "application/x-www-form-urlencoded", "If-None-Match": "*"}
        grant = json.loads(self.post(route, urlencode(parameters).encode("ascii"), headers))
        if grant.get("exists"):
            return
        path = urlsplit(grant["url"]).path
        if not re.fullmatch(r"/api/local/uploads/[A-Za-z0-9_-]+", path):
            raise RuntimeError("Zotero 返回了无法识别的上传地址。")
        self.request(path.removeprefix("/api/"), content, {"Content-Type": "application/octet-stream"})
        self.post(route, urlencode({"upload": grant["uploadKey"]}).encode("ascii"), headers)


def zotero_item(paper, collection):
    creators = []
    for author in filter(None, paper["authors"]):
        first, separator, last = author.rpartition(" ")
        author_fields = {"firstName": first, "lastName": last} if separator else {"name": author}
        creators.append({"creatorType": "author", **author_fields})
    is_preprint = paper["doi"].startswith("10.48550/arxiv.")
    return {
        "itemType": "preprint" if is_preprint else "journalArticle",
        "title": paper["title"], "creators": creators, "DOI": paper["doi"],
        "date": paper["date"], "abstractNote": paper["abstract"], "url": source_url(paper),
        "extra": f"OpenAlex: {paper['id']}", "collections": [collection],
        **({"repository": "arXiv"} if is_preprint else {}),
    }


def match_record(paper, records):
    for record in records:
        data = record["data"]
        doi = normalized_doi(data.get("DOI") or "")
        if paper["doi"] and doi:
            if paper["doi"] == doi:
                return record["key"]
        elif (
            "OpenAlex: " + paper["id"] in (data.get("extra") or "").splitlines()
            or paper_identity(paper["title"]) == paper_identity(data.get("title") or "")
        ):
            return record["key"]
    return None


def import_paper(zotero, collection, paper, records):
    parent = match_record(paper, records)
    attachments = [
        child for child in zotero.get(f"items/{parent}/children")
        if child["data"].get("contentType") == "application/pdf"
    ] if parent else []
    if any(child["data"].get("md5") for child in attachments):
        return "已有"
    if not paper["pdf_url"]:
        return "缺少开放 PDF"
    content = download_pdf(paper["pdf_url"])
    if not parent:
        parent = zotero.create("items", zotero_item(paper, collection))
    pending = next((child["key"] for child in attachments if child["data"].get("linkMode") == "imported_file"), None)
    attachment = pending or zotero.create("items", {
        "itemType": "attachment", "parentItem": parent, "linkMode": "imported_file",
        "title": "全文 PDF", "contentType": "application/pdf", "filename": "全文.pdf",
    })
    zotero.attach(attachment, content)
    return "已导入"


def save(state):
    papers = selected_papers(state)
    failures = state["failed_queries"]
    prefix = [f"有 {len(failures)} 组检索未完成。", ""] if failures else []
    if not papers:
        return {"output": "\n".join([*prefix, "没有找到符合研究方向的论文。"])}
    folder = Path(__file__).resolve().parent
    zotero = Zotero(folder)
    with (folder / f"zotero-{zotero.server}.lock").open("a+b") as lock:
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        except OSError:
            raise RuntimeError("另一个论文下载正在导入 Zotero，请稍后重试。") from None
        collection = zotero.collection()
        records = zotero.get(f"collections/{collection}/items/top")
        output = []
        for paper in papers:
            try:
                outcome = import_paper(zotero, collection, paper, records)
            except HTTPError as error:
                outcome = f"获取或导入失败（HTTP {error.code}）"
            except (RuntimeError, ValueError) as error:
                outcome = str(error)
            except OSError:
                outcome = "获取或导入时发生网络或文件错误"
            title = re.sub(r"([\\\[\]`*_<>&])", r"\\\1", " ".join(paper["title"].split()))
            output.append((outcome, f"- {outcome} · [{title}]({source_url(paper)})"))
    new = sum(outcome == "已导入" for outcome, line in output)
    existing = sum(outcome == "已有" for outcome, line in output)
    remaining = len(output) - new - existing
    summary = f"Zotero「论文下载」已导入 {new} 篇，已有 {existing} 篇，未取得或导入 {remaining} 篇。"
    return {"output": "\n".join([*prefix, summary, "", *(line for outcome, line in output)])}
