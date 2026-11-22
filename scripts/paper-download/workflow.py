"""Find open papers and save their bibliographic records and PDFs in Zotero."""

import ctypes
import hashlib
import json
import msvcrt
import os
import re
import subprocess
import time
from contextlib import contextmanager
from calendar import monthrange
from datetime import date
from ipaddress import ip_address
from pathlib import Path
from socket import getaddrinfo
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, urlopen

PMC_CONVERTER = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/"
PMC_BUCKET = "pmc-oa-opendata"
PMC_ARCHIVE = f"https://{PMC_BUCKET}.s3.amazonaws.com/"


def download_setting(state, name, default, label):
    value = state.get(name, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 1 or value % 1 != 0:
        raise ValueError(f"{label}必须是正整数。")
    return int(value)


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


class QueryRejected(RuntimeError):
    pass


def workspace_publication_range(state, today=None):
    window = state.get("publication_range")
    if window:
        return window
    today = today or date.today()
    years = download_setting(state, "publication_years", 3, "回溯年数")
    year = today.year - years
    if year < 1:
        raise ValueError("回溯年数超出发表日期范围。")
    day = min(today.day, monthrange(year, today.month)[1])
    return {"start": today.replace(year=year, day=day).isoformat(), "end": today.isoformat()}


def in_publication_range(value, window):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        return date.fromisoformat(window["start"]) <= date.fromisoformat(value) <= date.fromisoformat(window["end"])
    except ValueError:
        return False


def dated_openalex_papers(query, limit, remaining, window):
    params = {
        "search": query,
        "filter": f"from_publication_date:{window['start']},to_publication_date:{window['end']}",
        "per-page": min(max(12, limit), 200),
        "select": "id,title,authorships,doi,abstract_inverted_index,best_oa_location,primary_location,open_access,publication_date",
    }
    if api_key := os.environ.get("OPENALEX_API_KEY"):
        params["api_key"] = api_key
    request = Request("https://api.openalex.org/works?" + urlencode(params), headers={"User-Agent": "Autoloop literature research"})
    try:
        with urlopen(request, timeout=min(30, remaining)) as response:
            works = json.load(response)["results"]
    except HTTPError as error:
        if error.code in {400, 413, 414, 422}:
            raise QueryRejected(f"OpenAlex HTTP {error.code}：检索式或请求参数无效。") from None
        raise RuntimeError(f"OpenAlex HTTP {error.code}：检索未完成。") from None
    papers = []
    for work in works:
        publication_date = work.get("publication_date")
        if not work.get("title") or not in_publication_range(publication_date, window):
            continue
        words = (work.get("abstract_inverted_index") or {}).items()
        indexed = sorted((pos, word) for word, positions in words for pos in positions if 0 <= pos < 500)
        authors = [(item.get("author") or {}).get("display_name") for item in (work.get("authorships") or [])]
        oa = work.get("open_access") or {}
        pdf = ((work.get("best_oa_location") or {}).get("pdf_url") or
               (work.get("primary_location") or {}).get("pdf_url") or
               (oa.get("oa_url") if oa.get("is_oa") else None))
        papers.append({"paper_id": work["id"].rsplit("/", 1)[-1], "title": work["title"],
                       "published_date": publication_date, "doi": work.get("doi"),
                       "authors": "; ".join(author for author in authors if author),
                       "abstract": " ".join(word for _, word in indexed), "pdf_url": pdf})
    return papers


def openalex_papers(command, query, limit, remaining):
    result = subprocess.run(
        [*command, "search", "-s", "openalex", "-n", str(max(12, limit)), "--", query],
        capture_output=True, check=True, timeout=remaining, encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    payload = json.loads(result.stdout)
    # The pinned CLI sometimes reports upstream errors on stderr and still exits with code 0.
    errors = payload.get("errors") or {}
    diagnostic = (result.stderr or "") + "\n" + str(errors.get("openalex", ""))
    status = re.search(r"OpenAlex search failed with status (\d{3})\b", diagnostic, re.I)
    if not status:
        status = re.search(r"\b(\d{3})\s+Client Error\b", diagnostic, re.I)
    if status and status[1] in {"400", "413", "414", "422"}:
        reason = "请求过长" if status[1] in {"413", "414"} else "请求参数或检索式无效"
        raise QueryRejected(f"OpenAlex HTTP {status[1]}：{reason}")
    if status or errors or "OpenAlex search error:" in diagnostic:
        raise RuntimeError("OpenAlex 检索请求失败。")
    return payload["papers"]


def query_strings(raw, limit=3):
    terms = (" ".join(term.split()) for term in model_list(raw, "检索词"))
    return list(dict.fromkeys(term for term in terms if term))[:limit]


def search(state, command, rewrite=None):
    window = state.get("publication_range")
    def fetch(query, limit, remaining):
        return dated_openalex_papers(query, limit, remaining, window) if window else openalex_papers(command, query, limit, remaining)
    try:
        reviewed = state.get("reviewed_search")
        if reviewed:
            queries = list(dict.fromkeys(row["query"] for row in reviewed["queries"]))
        else:
            queries = query_strings(state["queries"])
    except ValueError:
        if rewrite is None:
            raise
        queries = []
    if not queries:
        note = "模型没有返回可用的检索词，本轮未完成文献检索。"
        if rewrite is None:
            raise ValueError(note)
        return {"candidates": [], "failed_queries": [], "search_timed_out": False, "search_note": note}
    max_papers = download_setting(state, "search_limit", state.get("max_papers", 30), "每条检索候选篇数")
    minutes = download_setting(state, "search_timeout_minutes", 5, "搜索时限（分钟）")
    deadline = time.monotonic() + minutes * 60
    candidates, ranks = {}, {}
    seen_ids, seen_dois, failed = set(), set(), []
    timed_out = False
    for index, query in enumerate(queries):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            failed.extend(queries[index:])
            break
        try:
            try:
                papers = fetch(query, max_papers, remaining)
            except QueryRejected as error:
                if rewrite is None or reviewed:
                    raise
                revised = rewrite(query, str(error), deadline - time.monotonic())
                if not revised or revised == query:
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, 0)
                papers = fetch(revised, max_papers, remaining)
        except subprocess.TimeoutExpired:
            timed_out = True
            failed.extend(queries[index:])
            break
        except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError):
            failed.append(query)
            continue
        for rank, result_paper in enumerate(papers):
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
            ranks[paper_id] = (rank, index)
            previous = candidates.get(key)
            if previous is None or (bool(paper["pdf_url"]), bool(doi)) > (
                bool(previous["pdf_url"]), bool(previous["doi"])
            ):
                candidates[key] = paper
    note = ""
    if len(failed) == len(queries):
        note = "OpenAlex 文献检索未完成，本轮没有可用于对照的论文。"
        if rewrite is None and not timed_out:
            raise RuntimeError(note)
    ordered = sorted(candidates.values(), key=lambda paper: ranks[paper["id"]]) if reviewed or state.get("interleave_results") else list(candidates.values())
    result = {"candidates": ordered, "failed_queries": failed, "search_timed_out": timed_out}
    return {**result, "search_note": note} if rewrite is not None else result


def search_with_rewrite(state, context, node, command):
    def rewrite(query, reason, remaining):
        if remaining <= 0:
            raise subprocess.TimeoutExpired(command, 0)
        update = context.agent(node["agentId"], node["prompt"], "queries",
                               {"rejected_query": query, "rejection_reason": reason},
                               ["rejected_query", "rejection_reason"], cwd=context.request["runDirectory"],
                               timeout=min(1, remaining / 60))
        terms = query_strings(update["queries"])
        return terms[0] if len(terms) == 1 else ""

    return search(state, command, rewrite)


def search_workspace_papers(state, context, node, command):
    target = download_setting(state, "max_papers", 30, "原文目标篇数")
    window = workspace_publication_range(state)
    result = search_with_rewrite({**state, "search_limit": min(60, target * 2), "publication_range": window}, context, node, command)
    return {**result, "publication_range": window}


def selected_papers(state, limit=None):
    if not state["candidates"]:
        return []
    papers = {paper["id"]: paper for paper in state["candidates"]}
    selected = dict.fromkeys(model_list(state["selected_papers"], "论文筛选"))
    if limit is None:
        limit = download_setting(state, "max_papers", 30, "最多下载篇数")
    return [papers[paper_id] for paper_id in selected if paper_id in papers][:limit]


def check_pdf_url(url):
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.port not in (None, 443):
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")
    try:
        addresses = getaddrinfo(parts.hostname, 443)
    except OSError as error:
        raise ValueError("无法解析 PDF 来源的域名。") from error
    if not addresses or not all(ip_address(result[4][0]).is_global for result in addresses):
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")


def download_pdf(url, deadline=None):
    limit = 50 * 1024 * 1024
    curl = Path(os.environ["SystemRoot"]) / "System32" / "curl.exe"
    with NamedTemporaryFile(suffix=".pdf", delete=False) as temporary:
        target = Path(temporary.name)
    try:
        for attempt in range(5):
            check_pdf_url(url)
            remaining = min(25, deadline - time.monotonic()) if deadline is not None else 25
            if remaining <= 0:
                raise ValueError("达到全文下载时限")
            try:
                result = subprocess.run(
                    [str(curl), "-q", "--silent", "--show-error", "--proto", "=https",
                     "--max-time", str(remaining), "--max-filesize", str(limit), "--output", str(target),
                     "--write-out", "%{http_code}\n%{redirect_url}", "--", url],
                    capture_output=True, timeout=remaining + 2, check=True, encoding="utf-8", errors="replace",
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


def public_pdf_locations(paper_id, deadline):
    if not re.fullmatch(r"W[0-9]+", paper_id):
        return []
    remaining = min(6, deadline - time.monotonic())
    if remaining <= 0:
        return []
    params = {"select": "best_oa_location,locations"}
    if os.environ.get("OPENALEX_API_KEY"):
        params["api_key"] = os.environ["OPENALEX_API_KEY"]
    request = Request(f"https://api.openalex.org/works/{paper_id}?{urlencode(params)}")
    try:
        with urlopen(request, timeout=remaining) as response:
            work = json.loads(response.read(2_000_000))
        return [location["pdf_url"] for location in [work.get("best_oa_location"), *work.get("locations", [])]
                if isinstance(location, dict) and location.get("is_oa") and isinstance(location.get("pdf_url"), str)]
    except (OSError, ValueError, TypeError, AttributeError):
        return []


def pmc_json(url, deadline):
    remaining = min(6, deadline - time.monotonic())
    if remaining <= 0:
        raise ValueError("达到开放归档查询时限")
    with urlopen(url, timeout=remaining) as response:
        data = json.loads(response.read(256_000))
    if not isinstance(data, dict):
        raise ValueError("开放归档返回的文献信息无效")
    return data


def pmc_archive_pdf(doi, deadline):
    params = urlencode({"ids": doi, "idtype": "doi", "format": "json", "versions": "yes"})
    data = pmc_json(PMC_CONVERTER + "?" + params, deadline)
    record = next((entry for entry in data.get("records", [])
                   if normalized_doi(entry.get("doi") or "") == doi), {})
    pmcid = record.get("pmcid") or ""
    if not re.fullmatch(r"PMC[0-9]+", pmcid):
        return None

    versions = sorted(record.get("versions", []), key=lambda entry: not entry.get("current"))
    candidates = dict.fromkeys(entry["pmcid"] for entry in versions
                               if re.fullmatch(rf"{pmcid}\.[1-9][0-9]*", entry.get("pmcid") or ""))
    for version in list(candidates)[:3]:
        try:
            metadata = pmc_json(PMC_ARCHIVE + f"{version}/{version}.json", deadline)
        except HTTPError as error:
            if error.code == 404:
                continue
            raise
        if (metadata.get("pmcid") != pmcid or normalized_doi(metadata.get("doi") or "") != doi
                or metadata.get("is_manuscript") is not False):
            continue
        pdf = urlsplit(metadata.get("pdf_url") or "")
        checksum = parse_qs(pdf.query).get("md5", [""])[0]
        if (pdf.scheme == "s3" and pdf.netloc == PMC_BUCKET and pdf.path == f"/{version}/{version}.pdf"
                and re.fullmatch(r"[0-9a-f]{32}", checksum)):
            return PMC_ARCHIVE + pdf.path.lstrip("/"), checksum
    return None


def download_open_pdf(paper, deadline, inspect_pdf):
    failures, tried = [], set()
    initial = paper.get("pdf_url")
    for sources in (lambda: [initial], lambda: public_pdf_locations(paper["id"], deadline)):
        for url in dict.fromkeys(filter(None, sources())):
            if url in tried or len(tried) >= 4 or time.monotonic() >= deadline:
                continue
            tried.add(url)
            try:
                content = download_pdf(url, deadline)
                inspect_pdf(content)
                return content, url
            except ValueError as error:
                failures.append(str(error))
    doi = normalized_doi(paper.get("doi") or "")
    if doi and time.monotonic() < deadline:
        try:
            archive = pmc_archive_pdf(doi, min(deadline, time.monotonic() + 12))
            if archive:
                url, checksum = archive
                content = download_pdf(url, deadline)
                if hashlib.md5(content, usedforsecurity=False).hexdigest() != checksum:
                    raise ValueError("PDF 与归档校验值不一致")
                inspect_pdf(content)
                return content, url
            failures.append("PMC 未找到同一 DOI 的正式出版 PDF")
        except (OSError, ValueError, TypeError, AttributeError) as error:
            failures.append(f"PMC 开放归档：{error}")
    if not failures and time.monotonic() >= deadline:
        failures.append("达到全文下载时限")
    raise ValueError("；".join(dict.fromkeys(failures)) or "缺少开放 PDF")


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

    def request(self, route, data=None, headers=None, timeout=20, method=None):
        request = Request(self.base + route, data=data, headers=headers or {}, method=method)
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

    def post(self, route, data, headers, method="POST"):
        for attempt in range(2):
            if not self.key:
                self.authorize()
            try:
                return self.request(self.library + route, data, {
                    **headers, "Zotero-Server-ID": self.server, "Zotero-API-Key": self.key,
                }, method=method)[1]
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

    def collection(self, name, parent=None):
        matches = [
            record["key"] for record in self.get(f"collections/{parent}/collections" if parent else "collections/top")
            if record["data"]["name"] == name
        ]
        if len(matches) > 1:
            raise RuntimeError(f"Zotero 有多个同名的「{name}」集合，请先保留一个。")
        return matches[0] if matches else self.create("collections", {
            "name": name, **({"parentCollection": parent} if parent else {}),
        })

    @contextmanager
    def write_lock(self):
        with self.key_path.with_suffix(".lock").open("a+b") as lock:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
            except OSError:
                raise RuntimeError("另一个工作流正在写入 Zotero，请稍后重试。") from None
            yield

    def set_collections(self, key, *, add, remove=()):
        route = f"items/{key}"
        for attempt in range(3):
            record = self.get(route)
            previous = record["data"]["collections"]
            collections = list(dict.fromkeys([*(value for value in previous if value not in remove), *add]))
            if collections == previous:
                return
            headers = {"Content-Type": "application/json", "If-Unmodified-Since-Version": str(record["version"])}
            try:
                self.post(route, self.encode({"collections": collections}), headers, method="PATCH")
                return
            except HTTPError as error:
                if error.code != 412 or attempt == 2:
                    raise

    def attach(self, key, content, filename="全文.pdf"):
        checksum = hashlib.md5(content).hexdigest()
        route = f"items/{key}/file"
        parameters = {
            "md5": checksum, "filename": filename, "filesize": len(content),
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

    def pdf_attachment(self, parent, title, filename, content, existing=()):
        pending = next((child["key"] for child in existing if child["data"].get("linkMode") == "imported_file"), None)
        attachment = pending or self.create("items", {
            "itemType": "attachment", "parentItem": parent, "linkMode": "imported_file",
            "title": title, "contentType": "application/pdf", "filename": filename,
        })
        self.attach(attachment, content, filename)
        return attachment


UNPROCESSED = "未处理"
PROCESSED = "已处理"
TRANSLATIONS = {"mono": "中文版", "dual": "中英对照版"}


def project_collections(zotero, name):
    parent = zotero.collection(name)
    return zotero.collection(UNPROCESSED, parent), zotero.collection(PROCESSED, parent)


def classify_processed(zotero, item):
    groups = zotero.get("collections")
    parents = {record["key"] for record in groups if not record["data"].get("parentCollection")}
    done = {
        record["data"]["parentCollection"]: record["key"]
        for record in groups
        if record["data"]["name"] == PROCESSED and record["data"].get("parentCollection") in parents
    }
    sources = set(item["data"]["collections"])
    moves = {
        record["key"]: done[record["data"]["parentCollection"]]
        for record in groups
        if record["key"] in sources and record["data"]["name"] == UNPROCESSED
        and record["data"].get("parentCollection") in done
    }
    if moves:
        zotero.set_collections(item["key"], add=list(moves.values()), remove=moves)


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
        and child["data"].get("title") not in TRANSLATIONS.values()
    ] if parent else []
    ready = [child for child in attachments if child["data"].get("md5")]
    if ready:
        existing = next((child for child in ready if child["data"].get("title") == "全文 PDF"), ready[0])
        return "已有", existing["key"]
    if not paper["pdf_url"]:
        return "缺少开放 PDF", None
    content = download_pdf(paper["pdf_url"])
    if not parent:
        parent = zotero.create("items", zotero_item(paper, collection))
    attachment = zotero.pdf_attachment(parent, "全文 PDF", "全文.pdf", content, attachments)
    return "已导入", attachment


def save(state):
    papers = selected_papers(state)
    failures = state["failed_queries"]
    prefix = []
    if state.get("search_timed_out"):
        minutes = download_setting(state, "search_timeout_minutes", 5, "搜索时限（分钟）")
        prefix.append(f"搜索达到 {minutes} 分钟时限，共保留 {len(state['candidates'])} 篇候选。")
    if failures:
        prefix.append(f"有 {len(failures)} 组检索未完成。")
    if prefix:
        prefix.append("")
    if not papers:
        note = state.get("search_note") or "没有找到符合研究方向的论文。"
        return {"output": "\n".join([*prefix, note]), "downloaded_refs": []}
    project = (state.get("project") or "").strip() or Path.cwd().name
    if not project or len(project) > 120:
        raise ValueError("请填写不超过 120 字的研究方向或项目名称。")
    folder = Path(__file__).resolve().parent
    zotero = Zotero(folder)
    refs = []
    with zotero.write_lock():
        pending, processed = project_collections(zotero, project)
        records = [*zotero.get(f"collections/{pending}/items/top"), *zotero.get(f"collections/{processed}/items/top")]
        output = []
        for paper in papers:
            try:
                outcome, attachment = import_paper(zotero, pending, paper, records)
                if attachment:
                    refs.append(f"zotero://select/library/items/{attachment}")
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
    summary = f"Zotero「{project} → 未处理」新增 {new} 篇，项目已有 {existing} 篇，未取得或导入 {remaining} 篇。"
    return {"output": "\n".join([*prefix, summary, "", *(line for outcome, line in output)]),
            "downloaded_refs": list(dict.fromkeys(refs))}
