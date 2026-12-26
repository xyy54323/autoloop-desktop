"""Find open papers and save their bibliographic records and PDFs in Zotero."""

import ctypes
import hashlib
import json
import msvcrt
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from calendar import monthrange
from datetime import date
from ipaddress import ip_address, ip_network
from pathlib import Path
from socket import getaddrinfo
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, urlopen

PMC_CONVERTER = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/"
PMC_BUCKET = "pmc-oa-opendata"
PMC_ARCHIVE = f"https://{PMC_BUCKET}.s3.amazonaws.com/"
SEARCH_SOURCES = {
    "semantic_scholar": "Semantic Scholar", "dblp": "DBLP", "openalex": "OpenAlex",
    "openalex_zh": "OpenAlex 中文", "crossref": "Crossref", "aminer": "AMiner",
    "arxiv": "arXiv", "doaj": "DOAJ", "europepmc": "Europe PMC",
    "hal": "HAL", "zenodo": "Zenodo", "core": "CORE", "cnki": "知网", "wanfang": "万方",
}
SOURCE_COOLDOWN = {}
FAKE_IP_NETWORK = ip_network("198.18.0.0/15")
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/142.0.0.0 Safari/537.36"
)
MDPI_JOURNAL_SLUGS = {
    "1996-1073": "energies",
    "2071-1050": "sustainability",
    "2073-8994": "symmetry",
    "2076-3417": "applsci",
    "2077-1312": "jmse",
    "2078-2489": "information",
    "2079-9292": "electronics",
}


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
    openalex_id = paper.get("openalex_id") or paper["id"]
    if re.fullmatch(r"W[0-9]+", openalex_id):
        return "https://openalex.org/" + openalex_id
    return paper.get("link", "")


def valid_paper_id(value):
    return isinstance(value, str) and bool(re.fullmatch(r"W[0-9]+|P[0-9a-f]{24}", value))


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


def publication_bounds(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}(?:-\d{2}(?:-\d{2})?)?", value):
        raise ValueError("Invalid publication date")
    parts = list(map(int, value.split("-")))
    if len(parts) == 1:
        return date(parts[0], 1, 1), date(parts[0], 12, 31)
    if len(parts) == 2:
        return date(*parts, 1), date(*parts, monthrange(*parts)[1])
    day = date(*parts)
    return day, day


def in_publication_range(value, window):
    try:
        earliest, latest = publication_bounds(value)
        return date.fromisoformat(window["start"]) <= earliest <= latest <= date.fromisoformat(window["end"])
    except ValueError:
        return False


def published_date(value):
    try:
        publication_bounds(value)
        return value
    except ValueError:
        return ""


def search_json(url, params, remaining, headers=None):
    request = Request(url + "?" + urlencode(params), headers={"User-Agent": "Autoloop literature research"})
    for name, value in (headers or {}).items():
        request.add_unredirected_header(name, value)
    try:
        with urlopen(request, timeout=min(12, remaining)) as response:
            try:
                return json.loads(response.read(8_000_000))
            except ValueError:
                status = getattr(response, "status", None)
                raise RuntimeError(f"返回非 JSON 响应（HTTP {status}）" if status else "返回非 JSON 响应") from None
    except HTTPError as error:
        if error.code in {400, 413, 414, 422}:
            raise QueryRejected(f"HTTP {error.code}：检索式或请求参数无效。") from None
        raise RuntimeError(f"HTTP {error.code}") from None


def search_bytes(url, params, remaining, headers=None):
    request = Request(url + "?" + urlencode(params), headers={"User-Agent": "Autoloop literature research"})
    for name, value in (headers or {}).items():
        request.add_unredirected_header(name, value)
    try:
        with urlopen(request, timeout=min(12, remaining)) as response:
            return response.read(8_000_000)
    except HTTPError as error:
        if error.code in {400, 413, 414, 422}:
            raise QueryRejected(f"HTTP {error.code}：检索式或请求参数无效。") from None
        raise RuntimeError(f"HTTP {error.code}") from None


def result_list(value):
    if not isinstance(value, list):
        raise ValueError("Invalid search results")
    return value


def provider_request(url, payload, deadline, headers, read_response):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError("达到检索时限")
    request = Request(url, data=json.dumps(payload, ensure_ascii=False).encode(), method="POST",
                      headers={"Content-Type": "application/json", "User-Agent": "Autoloop literature research"})
    for name, value in headers.items():
        request.add_unredirected_header(name, value)
    try:
        with build_opener(NoRedirect()).open(request, timeout=remaining) as response:
            return read_response(response), response.headers
    except HTTPError as error:
        message = "：请检查本机授权和订阅权限" if error.code in {401, 403} else ""
        raise RuntimeError(f"HTTP {error.code}{message}") from None


def candidate(source, source_id, title, authors, doi, published, *, abstract="", pdf_url="", link=""):
    doi = normalized_doi(doi or "")
    if source == "openalex":
        key = source_id
    else:
        identity = f"doi:{doi}" if doi else f"{source}:{source_id}" if source_id else ""
        key = "P" + hashlib.sha256(identity.encode()).hexdigest()[:24] if identity else ""
    return {
        "id": key, "title": " ".join((title or "").split()),
        "authors": [name.strip() for name in authors if isinstance(name, str) and name.strip()][:60],
        "doi": doi, "date": published_date(published), "abstract": (abstract or "")[:1400],
        "pdf_url": pdf_url or "", "link": link, "source": SEARCH_SOURCES[source],
        **({"openalex_id": key} if source == "openalex" else {}),
    }


def openalex_papers(query, limit, remaining, window, language=None):
    params = {
        "search": query, "per_page": min(max(12, limit), 200),
        "select": "id,title,authorships,doi,abstract_inverted_index,best_oa_location,primary_location,open_access,publication_date",
    }
    filters = []
    if window:
        filters.extend([f"from_publication_date:{window['start']}", f"to_publication_date:{window['end']}"])
    if language:
        filters.append(f"language:{language}")
    if filters:
        params["filter"] = ",".join(filters)
    if api_key := os.environ.get("OPENALEX_API_KEY"):
        params["api_key"] = api_key
    works = result_list(search_json("https://api.openalex.org/works", params, remaining)["results"])
    papers = []
    for work in works:
        words = (work.get("abstract_inverted_index") or {}).items()
        indexed = sorted((pos, word) for word, positions in words for pos in positions if 0 <= pos < 500)
        authors = [(item.get("author") or {}).get("display_name") for item in (work.get("authorships") or [])]
        oa = work.get("open_access") or {}
        pdf = ((work.get("best_oa_location") or {}).get("pdf_url") or
               (work.get("primary_location") or {}).get("pdf_url") or
               (oa.get("oa_url") if oa.get("is_oa") else None))
        key = (work.get("id") or "").rsplit("/", 1)[-1]
        if re.fullmatch(r"W[0-9]+", key):
            papers.append(candidate("openalex", key, work.get("title"), authors, work.get("doi"), work.get("publication_date"),
                                    abstract=" ".join(word for _, word in indexed), pdf_url=pdf))
    return papers


def semantic_scholar_papers(query, limit, remaining, window):
    params = {"query": query, "limit": min(limit, 100),
              "fields": "title,authors,year,publicationDate,externalIds,abstract,openAccessPdf"}
    if window:
        params["publicationDateOrYear"] = f"{window['start']}:{window['end']}"
    key = os.environ.get("SEMANTIC_SCHOLAR_API_KEY") or os.environ.get("S2_API_KEY")
    headers = {"x-api-key": key} if key else {}
    data = search_json("https://api.semanticscholar.org/graph/v1/paper/search", params, remaining, headers)
    papers = []
    for row in result_list((data.get("data") or []) if data.get("total") == 0 else data["data"]):
        key = row.get("paperId") or ""
        link = "https://www.semanticscholar.org/paper/" + quote(key, safe="") if key else ""
        papers.append(candidate("semantic_scholar", key, row.get("title"),
                                [author.get("name") for author in row.get("authors") or []],
                                (row.get("externalIds") or {}).get("DOI"),
                                row.get("publicationDate") or str(row.get("year") or ""), abstract=row.get("abstract"),
                                pdf_url=(row.get("openAccessPdf") or {}).get("url"), link=link))
    return papers


def arxiv_papers(query, limit, remaining, window):
    params = {
        "search_query": f"all:({query})",
        "start": 0,
        "max_results": min(limit, 100),
        "sortBy": "relevance",
        "sortOrder": "descending",
    }
    try:
        root = ET.fromstring(search_bytes("https://export.arxiv.org/api/query", params, remaining))
    except ET.ParseError as error:
        raise RuntimeError("arXiv 返回格式无效") from error
    namespace = {"atom": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
    papers = []
    for entry in root.findall("atom:entry", namespace):
        title = " ".join((entry.findtext("atom:title", "", namespace) or "").split())
        link = (entry.findtext("atom:id", "", namespace) or "").strip()
        published = (entry.findtext("atom:published", "", namespace) or "")[:10]
        authors = [author.findtext("atom:name", "", namespace) for author in entry.findall("atom:author", namespace)]
        abstract = (entry.findtext("atom:summary", "", namespace) or "").strip()
        doi = (entry.findtext("arxiv:doi", "", namespace) or "").strip()
        pdf_url = next((
            node.get("href") for node in entry.findall("atom:link", namespace)
            if node.get("title") == "pdf" or node.get("type") == "application/pdf"
        ), "")
        arxiv_id = link.rsplit("/", 1)[-1] if link else ""
        if title and arxiv_id:
            papers.append(candidate(
                "arxiv", arxiv_id, title, authors, doi, published,
                abstract=abstract, pdf_url=pdf_url, link=link,
            ))
    return papers


def doaj_papers(query, limit, remaining, window):
    params = {"pageSize": min(limit, 100), "page": 1}
    data = search_json("https://doaj.org/api/search/articles/" + quote(query, safe=""), params, remaining)
    papers = []
    for item in result_list(data.get("results") or []):
        bib = item.get("bibjson") or {}
        title = " ".join(str(bib.get("title") or "").split())
        authors = [
            author.get("name") for author in bib.get("author") or []
            if isinstance(author, dict) and author.get("name")
        ]
        doi = next((
            identifier.get("id") for identifier in bib.get("identifier") or []
            if isinstance(identifier, dict) and str(identifier.get("type", "")).lower() == "doi"
        ), "")
        year = str(bib.get("year") or "")
        month = str(bib.get("month") or "")
        published = f"{year}-{int(month):02}-01" if year.isdigit() and month.isdigit() else year
        links = [link for link in bib.get("link") or [] if isinstance(link, dict)]
        pdf_url = next((link.get("url") for link in links
                        if str(link.get("url", "")).lower().endswith(".pdf")), "")
        landing = next((link.get("url") for link in links
                        if str(link.get("type", "")).lower() == "fulltext"), "")
        if title:
            papers.append(candidate(
                "doaj", str(item.get("id") or ""), title, authors, doi, published,
                abstract=str(bib.get("abstract") or ""), pdf_url=pdf_url, link=landing,
            ))
    return papers


def europepmc_papers(query, limit, remaining, window):
    params = {"query": query, "format": "json", "pageSize": min(limit, 100), "resultType": "core"}
    data = search_json("https://www.ebi.ac.uk/europepmc/webservices/rest/search", params, remaining)
    papers = []
    for item in result_list((data.get("resultList") or {}).get("result") or []):
        title = " ".join(str(item.get("title") or "").split())
        authors = [name.strip() for name in str(item.get("authorString") or "").split(",") if name.strip()]
        doi = item.get("doi") or ""
        published = item.get("firstPublicationDate") or str(item.get("pubYear") or "")
        urls = (item.get("fullTextUrlList") or {}).get("fullTextUrl") or []
        if isinstance(urls, dict):
            urls = [urls]
        pdf_url = next((url.get("url") for url in urls
                        if isinstance(url, dict) and url.get("documentStyle") == "pdf"), "")
        landing = next((url.get("url") for url in urls
                        if isinstance(url, dict) and url.get("documentStyle") == "html"), "")
        if title:
            papers.append(candidate(
                "europepmc", str(item.get("id") or ""), title, authors, doi, published,
                abstract=str(item.get("abstractText") or ""), pdf_url=pdf_url, link=landing,
            ))
    return papers


def hal_papers(query, limit, remaining, window):
    params = {
        "q": query,
        "rows": min(limit, 100),
        "wt": "json",
        "fl": "halId_s,title_s,authFullName_s,abstract_s,doiId_s,publicationDateY_i,uri_s,fileMain_s",
    }
    data = search_json("https://api.archives-ouvertes.fr/search/", params, remaining)
    papers = []
    for doc in result_list((data.get("response") or {}).get("docs") or []):
        titles = doc.get("title_s") or []
        title = " ".join(str(titles[0] if isinstance(titles, list) and titles else titles).split())
        authors = doc.get("authFullName_s") or []
        if isinstance(authors, str):
            authors = [authors]
        doi = doc.get("doiId_s") or ""
        if isinstance(doi, list):
            doi = doi[0] if doi else ""
        pdf_url = doc.get("fileMain_s") or ""
        if isinstance(pdf_url, list):
            pdf_url = pdf_url[0] if pdf_url else ""
        if pdf_url and not str(pdf_url).startswith("http"):
            pdf_url = "https://hal.science/" + str(pdf_url).lstrip("/")
        if title:
            papers.append(candidate(
                "hal", str(doc.get("halId_s") or ""), title, authors, doi,
                str(doc.get("publicationDateY_i") or ""), abstract=str(doc.get("abstract_s") or ""),
                pdf_url=str(pdf_url or ""), link=str(doc.get("uri_s") or ""),
            ))
    return papers


def zenodo_papers(query, limit, remaining, window):
    params = {"q": query, "size": min(limit, 100), "sort": "mostrecent"}
    data = search_json("https://zenodo.org/api/records", params, remaining)
    papers = []
    for hit in result_list((data.get("hits") or {}).get("hits") or []):
        metadata = hit.get("metadata") or {}
        title = " ".join(str(metadata.get("title") or "").split())
        authors = [
            creator.get("name") for creator in metadata.get("creators") or []
            if isinstance(creator, dict) and creator.get("name")
        ]
        pdf_url = next((
            (file.get("links") or {}).get("self")
            for file in hit.get("files") or []
            if isinstance(file, dict) and str(file.get("key", "")).lower().endswith(".pdf")
        ), "")
        links = hit.get("links") or {}
        if title:
            papers.append(candidate(
                "zenodo", str(hit.get("id") or ""), title, authors, metadata.get("doi") or "",
                str(metadata.get("publication_date") or ""), abstract=str(metadata.get("description") or ""),
                pdf_url=str(pdf_url or ""), link=str(links.get("self_html") or links.get("self") or ""),
            ))
    return papers


def core_papers(query, limit, remaining, window):
    api_key = os.environ.get("CORE_API_KEY")
    if not api_key:
        return []
    params = {"q": query, "limit": min(limit, 100), "offset": 0}
    data = search_json(
        "https://api.core.ac.uk/v3/search/works", params, remaining,
        {"Authorization": f"Bearer {api_key}"},
    )
    papers = []
    for item in result_list(data.get("results") or []):
        title = " ".join(str(item.get("title") or "").split())
        authors = [
            author.get("name") for author in item.get("authors") or []
            if isinstance(author, dict) and author.get("name")
        ]
        pdf_url = item.get("downloadUrl") or ""
        if not pdf_url:
            pdf_url = next((url for url in item.get("fullTextUrls") or []
                            if str(url).lower().endswith(".pdf")), "")
        if title:
            papers.append(candidate(
                "core", str(item.get("id") or ""), title, authors, item.get("doi") or "",
                str(item.get("publishedDate") or "")[:10], abstract=str(item.get("abstract") or ""),
                pdf_url=str(pdf_url or ""), link=str(item.get("url") or ""),
            ))
    return papers


def dblp_papers(query, limit, remaining, window):
    data = search_json("https://dblp.org/search/publ/api", {"q": query, "format": "json", "h": min(limit * 2, 100)}, remaining)
    result = data["result"]
    if str(result.get("status", {}).get("@code", "200")) != "200":
        raise ValueError("DBLP search failed")
    papers = []
    for hit in result_list(result["hits"].get("hit", [])):
        row = hit["info"]
        key = row.get("key") or ""
        authors = (row.get("authors") or {}).get("author") or []
        if isinstance(authors, (str, dict)):
            authors = [authors]
        authors = [name.get("text") if isinstance(name, dict) else name for name in authors]
        link = "https://dblp.org/rec/" + quote(key, safe="/") if key else ""
        papers.append(candidate("dblp", key, row.get("title"), authors, row.get("doi"), str(row.get("year") or ""), link=link))
    return papers


def crossref_date(item):
    for field in ("published", "published-online", "published-print", "issued"):
        parts = ((item.get(field) or {}).get("date-parts") or [[]])[0]
        if parts and all(type(part) is int for part in parts):
            value = "-".join([f"{parts[0]:04}", *(f"{part:02}" for part in parts[1:])])
            if published_date(value):
                return value
    return ""


def crossref_papers(query, limit, remaining, window):
    params = {"query.bibliographic": query, "rows": min(limit, 100),
              "select": "DOI,title,original-title,author,published,published-online,published-print,issued"}
    if window:
        params["filter"] = f"from-pub-date:{window['start']},until-pub-date:{window['end']}"
    data = search_json("https://api.crossref.org/works", params, remaining)
    papers = []
    for row in result_list(data["message"]["items"]):
        titles = row.get("title") or [""]
        title = next((title for title in row.get("original-title") or [] if chinese(title) and not chinese(titles[0])), titles[0])
        authors = [" ".join(filter(None, (a.get("given"), a.get("family"), a.get("name")))) for a in row.get("author") or []]
        papers.append(candidate("crossref", "", title, authors, row.get("DOI"), crossref_date(row)))
    return papers


def aminer_papers(query, limit, remaining, window):
    data = search_json("https://datacenter.aminer.cn/gateway/open_platform/api/paper/search",
                       {"title": query, "page": 1, "size": min(limit, 20)}, remaining,
                       {"Authorization": os.environ["AMINER_API_KEY"]})
    if str(data.get("code")) != "200":
        raise ValueError("AMiner search failed")
    papers = []
    for row in result_list(data["data"] if data["data"] is not None else []):
        key = row.get("id") or ""
        link = "https://www.aminer.cn/pub/" + quote(key, safe="") if key else ""
        papers.append(candidate("aminer", key, row.get("title_zh") or row.get("title"),
                                [row.get("first_author")], row.get("doi"), str(row.get("year") or ""), link=link))
    return papers


def source_text(value):
    if isinstance(value, list):
        return next((str(item) for item in value if isinstance(item, (str, int)) and item), "")
    return str(value) if isinstance(value, (str, int)) else ""


def source_authors(value):
    if isinstance(value, str):
        return re.split(r"[;；、]", value)
    if not isinstance(value, list):
        return []
    return [source_text(author.get("name")) if isinstance(author, dict) else source_text(author) for author in value]


def wanfang_papers(query, limit, remaining, window):
    headers = {"X-Ca-AppKey": os.environ["WFDATA_APP_KEY"]}
    if app_code := os.environ.get("WFDATA_APP_CODE"):
        headers["Authorization"] = f"APPCODE {app_code}"
    payload = {
        "collections": ["OpenPeriodicalChi", "OpenThesis", "OpenConference"], "query": query,
        "rows": min(limit, 50), "start": 0,
        "returned_fields": ["Id", "Title", "Creator", "DOI", "PublishDate", "PublishYear", "Abstract"],
    }
    data, _ = provider_request("https://api.wanfangdata.com.cn/openwanfang/getQuery", payload,
                               time.monotonic() + remaining, headers, lambda response: json.loads(response.read(8_000_000)))
    if not isinstance(data, dict) or not isinstance(data.get("documents"), list):
        raise RuntimeError("万方未返回文献列表，请检查检索接口订阅权限")
    papers = []
    for row in data["documents"]:
        fields = row.get("fields") if isinstance(row, dict) else None
        if not isinstance(fields, dict):
            continue
        source_id = source_text(fields.get("Id"))
        kind = {"Periodical": "periodical", "Thesis": "thesis", "Conference": "conference"}.get(
            row.get("resource_type") or row.get("resourceType"))
        link = f"https://d.wanfangdata.com.cn/{kind}/{quote(source_id, safe='')}" if kind and source_id else ""
        papers.append(candidate("wanfang", source_id, source_text(fields.get("Title")),
                                source_authors(fields.get("Creator")), source_text(fields.get("DOI")),
                                source_text(fields.get("PublishDate")) or source_text(fields.get("PublishYear")),
                                abstract=source_text(fields.get("Abstract")), link=link))
    return papers


def mcp_response(response, request_id, deadline):
    if request_id is None:
        return None
    if "text/event-stream" not in response.headers.get("Content-Type", ""):
        return json.loads(response.read(8_000_000))
    data_lines = []
    length = 0
    while line := response.readline(8_000_001 - length):
        length += len(line)
        if length > 8_000_000 or time.monotonic() >= deadline:
            raise RuntimeError("知网 MCP 检索响应超过大小或时间限制")
        if not line.strip() and data_lines:
            message = json.loads(b"\n".join(data_lines))
            if message.get("id") == request_id:
                return message
            data_lines.clear()
        elif line.startswith(b"data:"):
            data_lines.append(line[5:].strip())
    raise RuntimeError("知网 MCP 未返回检索响应")


def cnki_tool_arguments(tools, query, limit):
    specified = os.environ.get("CNKI_MCP_SEARCH_TOOL")
    available = []
    for tool in tools:
        if not isinstance(tool, dict) or not isinstance(tool.get("name"), str):
            continue
        name = tool["name"]
        if specified and name != specified:
            continue
        if (tool.get("annotations") or {}).get("destructiveHint") is True or (
                not re.search(r"search|retriev|检索", name, re.IGNORECASE) and not specified):
            continue
        schema = tool.get("inputSchema") or {}
        properties = schema.get("properties") or {}
        term = next((key for key in ("query", "keyword", "keywords", "searchQuery", "searchText", "text")
                     if properties.get(key, {}).get("type") in ("string", "array")), None)
        if not term:
            continue
        args = {term: [query] if properties[term]["type"] == "array" else query}
        for key in ("limit", "pageSize", "page_size", "size"):
            if properties.get(key, {}).get("type") == "integer":
                maximum = properties[key].get("maximum")
                args[key] = min(limit, maximum) if isinstance(maximum, int) else limit
                break
        for key in ("page", "pageIndex", "pageNum"):
            if key in schema.get("required", []):
                args[key] = properties[key].get("default", 1)
        for key in schema.get("required", []):
            if key not in args and "default" in properties.get(key, {}):
                args[key] = properties[key]["default"]
        if all(key in args for key in schema.get("required", [])):
            available.append((name, args))
    if len(available) != 1:
        raise RuntimeError("请核对知网学术文献服务的检索工具名称与参数")
    return available[0]


def cnki_records(result):
    if result.get("isError"):
        raise RuntimeError("知网检索工具返回错误，请检查服务授权或检索参数")
    blocks = [result["structuredContent"]] if isinstance(result.get("structuredContent"), (dict, list)) else []
    if not blocks:
        for entry in result.get("content", []):
            if not isinstance(entry, dict) or entry.get("type") != "text":
                continue
            try:
                raw = entry.get("text", "").strip()
                fenced = re.fullmatch(r"```(?:json)?\s*([\s\S]*?)\s*```", raw, re.IGNORECASE)
                blocks.append(json.loads(fenced[1] if fenced else raw))
            except (ValueError, TypeError):
                continue
    rows = []
    recognized = False
    for block in blocks:
        for _ in range(4):
            if isinstance(block, list):
                rows.extend(block)
                recognized = True
                break
            if not isinstance(block, dict):
                break
            if "title" in block or "Title" in block:
                rows.append(block)
                recognized = True
                break
            block = next((block[key] for key in ("papers", "results", "items", "records", "documents", "data")
                          if isinstance(block.get(key), (list, dict))), None)
    if not recognized:
        raise RuntimeError("知网 MCP 未返回可识别的结构化文献列表")
    return rows


def cnki_papers(query, limit, remaining, window):
    service = os.environ["CNKI_SERVICE_CODE"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", service):
        raise RuntimeError("知网学术文献服务代码格式无效")
    url = f"https://mcp.cnki.net/mcp/{service}"
    deadline = time.monotonic() + remaining
    headers = {"X-MCP-Key": os.environ["CNKI_MCP_KEY"], "Accept": "application/json, text/event-stream"}

    def rpc(method, request_id=None, params=None):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if request_id is not None:
            message["id"] = request_id
        response, response_headers = provider_request(url, message, deadline, headers,
                                                     lambda stream: mcp_response(stream, request_id, deadline))
        if request_id is None:
            return {}, response_headers
        if not isinstance(response, dict) or response.get("id") != request_id or not isinstance(response.get("result"), dict):
            raise RuntimeError(f"知网 MCP 调用失败：{method}，请核对订阅权限与服务配置")
        return response["result"], response_headers

    info, response_headers = rpc("initialize", 1, {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "Autoloop", "version": "1"},
    })
    version = info.get("protocolVersion")
    if version not in {"2025-03-26", "2025-06-18", "2025-11-25"}:
        raise RuntimeError("知网 MCP 协议版本不受支持")
    headers["MCP-Protocol-Version"] = version
    if session := response_headers.get("Mcp-Session-Id"):
        if not re.fullmatch(r"[!-~]{1,512}", session):
            raise RuntimeError("知网 MCP 会话编号格式无效")
        headers["Mcp-Session-Id"] = session
    rpc("notifications/initialized")
    inventory, _ = rpc("tools/list", 2)
    name, arguments = cnki_tool_arguments(result_list(inventory.get("tools")), query, min(limit, 50))
    result, _ = rpc("tools/call", 3, {"name": name, "arguments": arguments})
    papers = []
    for row in cnki_records(result)[:limit]:
        if not isinstance(row, dict):
            continue
        link = source_text(row.get("url") or row.get("link"))
        parts = urlsplit(link)
        if parts.scheme != "https" or not parts.hostname or not (
                parts.hostname.endswith(".cnki.net") or parts.hostname.endswith(".cnki.com.cn")):
            link = ""
        papers.append(candidate("cnki", source_text(row.get("id") or row.get("fileName")) or link,
                                source_text(row.get("title") or row.get("Title")),
                                source_authors(row.get("authors") or row.get("author")),
                                source_text(row.get("doi") or row.get("DOI")),
                                source_text(row.get("publishDate") or row.get("publish_date") or row.get("date") or row.get("year")),
                                abstract=source_text(row.get("abstract") or row.get("summary")), link=link))
    if not any(paper["title"] and paper["id"] for paper in papers) and papers:
        raise RuntimeError("知网 MCP 文献字段与当前检索格式不匹配")
    return papers


def chinese(value):
    return bool(re.search(r"[\u3400-\u9fff]", value or ""))


def title_terms(text):
    words = re.findall(r"[a-z0-9]+|[\u3400-\u9fff]+", text.casefold())
    terms = set()
    for word in words:
        if chinese(word) and len(word) > 1:
            terms.update(word[i:i+2] for i in range(len(word) - 1))
        elif word not in {"and", "or", "not"}:
            terms.add(word)
    return terms


def chinese_title_rank(terms, title):
    title_tokens = title_terms(title)
    overlap = len(terms & title_tokens)
    return chinese(title), overlap, overlap / max(1, len(terms | title_tokens))


def paper_rank(terms, paper):
    text = " ".join((paper.get("title") or "", paper.get("abstract") or ""))
    tokens = title_terms(text)
    overlap = len(terms & tokens) / max(1, len(terms))
    return overlap + (0.15 if paper.get("pdf_url") else 0) + (0.05 if paper.get("doi") else 0)


def chinese_paper_rank(terms, paper):
    return (*chinese_title_rank(terms, paper.get("title") or ""),
            bool(paper.get("pdf_url")), bool(paper.get("doi")))


def merge_papers(existing, incoming, prefer_chinese=False):
    def title_author(paper):
        return paper_identity(paper["title"]), paper_identity(next(iter(paper["authors"]), ""))

    for paper in incoming:
        title, author = title_author(paper)
        match = next((row for row in existing if row["id"] == paper["id"]
                      or (paper["doi"] and row["doi"] == paper["doi"])
                      or (title and author and title_author(row) == (title, author)
                          and (not paper["doi"] or not row["doi"]))), None)
        if match is None:
            existing.append(paper)
            continue
        for name in ("doi", "pdf_url", "abstract", "link", "openalex_id"):
            if paper.get(name) and not match.get(name):
                match[name] = paper[name]
        if prefer_chinese and chinese(paper["title"]) and not chinese(match["title"]):
            match["title"] = paper["title"]
        if len(paper["authors"]) > len(match["authors"]):
            match["authors"] = paper["authors"]
        if len(paper["date"]) > len(match["date"]):
            match["date"] = paper["date"]


def search_sources(query, limit, deadline, window, attempts):
    rejections = []

    def fetch(source, provider):
        now = time.monotonic()
        if SOURCE_COOLDOWN.get(source, 0) > now:
            return source, [], {"source": SEARCH_SOURCES[source], "status": "skipped",
                                "reason": "本轮已触发限流，稍后重试"}
        remaining = min(20 if source == "cnki" else 8, deadline - now)
        if remaining <= 0:
            return source, [], {"source": SEARCH_SOURCES[source], "status": "error", "reason": "达到检索时限"}
        try:
            papers = [paper for paper in provider(query, limit, remaining, window)
                      if paper["title"] and valid_paper_id(paper["id"])
                      and (not window or in_publication_range(paper["date"], window))]
            return source, papers, {"source": SEARCH_SOURCES[source],
                                    "status": "ok" if papers else "empty", "count": len(papers)}
        except QueryRejected as error:
            rejections.append(str(error))
            return source, [], {"source": SEARCH_SOURCES[source], "status": "error", "reason": str(error)}
        except RuntimeError as error:
            reason = str(error)
            if "HTTP 429" in reason:
                SOURCE_COOLDOWN[source] = time.monotonic() + 45
            elif "HTTP 202" in reason:
                SOURCE_COOLDOWN[source] = time.monotonic() + 120
            return source, [], {"source": SEARCH_SOURCES[source], "status": "error", "reason": reason}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            if source in {"arxiv", "semantic_scholar", "dblp"}:
                SOURCE_COOLDOWN[source] = time.monotonic() + 600
            return source, [], {"source": SEARCH_SOURCES[source], "status": "error",
                                "reason": "请求失败、超时或返回格式无效"}

    papers = []
    if chinese(query):
        providers = [
            ("openalex_zh", lambda *args: openalex_papers(*args, language="zh")),
            ("crossref", crossref_papers),
            ("doaj", doaj_papers),
            ("semantic_scholar", semantic_scholar_papers),
            ("openalex", openalex_papers),
        ]
        for source, provider, keys in (
            ("cnki", cnki_papers, ("CNKI_MCP_KEY", "CNKI_SERVICE_CODE")),
            ("wanfang", wanfang_papers, ("WFDATA_APP_KEY",)),
        ):
            if all(os.environ.get(key) for key in keys):
                providers.insert(0, (source, provider))
            else:
                attempts.append({"source": SEARCH_SOURCES[source], "status": "skipped", "reason": "本机未配置检索授权"})
        if os.environ.get("AMINER_API_KEY"):
            providers.insert(0, ("aminer", aminer_papers))
        with ThreadPoolExecutor(max_workers=min(6, len(providers))) as pool:
            futures = [(source, pool.submit(fetch, source, provider)) for source, provider in providers]
            source_rows = []
            for source, future in futures:
                _, rows, attempt = future.result()
                attempts.append(attempt)
                source_rows.append(rows)
            for rows in source_rows:
                merge_papers(papers, rows, prefer_chinese=True)
        terms = title_terms(query)
        papers.sort(key=lambda paper: chinese_paper_rank(terms, paper), reverse=True)
    else:
        providers = [
            ("openalex", openalex_papers),
            ("arxiv", arxiv_papers),
            ("semantic_scholar", semantic_scholar_papers),
            ("crossref", crossref_papers),
            ("doaj", doaj_papers),
            ("europepmc", europepmc_papers),
            ("hal", hal_papers),
            ("zenodo", zenodo_papers),
            ("dblp", dblp_papers),
        ]
        if os.environ.get("CORE_API_KEY"):
            providers.append(("core", core_papers))
        with ThreadPoolExecutor(max_workers=min(8, len(providers))) as pool:
            futures = [(source, pool.submit(fetch, source, provider)) for source, provider in providers]
            source_rows = []
            for source, future in futures:
                _, rows, attempt = future.result()
                attempts.append(attempt)
                source_rows.append(rows)
            for rows in source_rows:
                merge_papers(papers, rows)
        terms = title_terms(query)
        papers.sort(key=lambda paper: paper_rank(terms, paper), reverse=True)
    if not papers and rejections and time.monotonic() < deadline:
        raise QueryRejected("；".join(dict.fromkeys(rejections)))
    return papers[:limit]


def query_strings(raw, limit=3):
    terms = (" ".join(term.split()) for term in model_list(raw, "检索词"))
    return list(dict.fromkeys(term for term in terms if term))[:limit]


def search(state, command, rewrite=None):
    window = state.get("publication_range")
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
        return {"candidates": [], "failed_queries": [], "search_timed_out": False, "search_attempts": [], "search_note": note}
    max_papers = download_setting(state, "search_limit", state.get("max_papers", 30), "每条检索候选篇数")
    minutes = download_setting(state, "search_timeout_minutes", 5, "搜索时限（分钟）")
    deadline = time.monotonic() + minutes * 60
    batches, failed, attempts = [], [], []
    timed_out = False
    for index, query in enumerate(queries):
        if time.monotonic() >= deadline:
            timed_out = True
            failed.extend(queries[index:])
            break
        sources = []
        record = {"query": query, "sources": sources}
        attempts.append(record)
        try:
            try:
                papers = search_sources(query, max_papers, deadline, window, sources)
            except QueryRejected as error:
                if rewrite is None or reviewed:
                    raise
                if deadline - time.monotonic() < 30:
                    raise
                revised = rewrite(query, str(error), deadline - time.monotonic())
                if not revised or revised == query:
                    raise
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(command, 0)
                retry = []
                record["retry"] = {"query": revised, "sources": retry}
                papers = search_sources(revised, max_papers, deadline, window, retry)
                sources = retry
        except subprocess.TimeoutExpired:
            timed_out = True
            failed.extend(queries[index:])
            break
        except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError):
            failed.append(query)
            continue
        batches.append(papers)
        timed_out = time.monotonic() >= deadline
        if not papers and (timed_out or any(row["status"] == "error" for row in sources)):
            failed.append(query)
        if timed_out:
            failed.extend(queries[index + 1:])
            break
    note = "文献检索未完成，本轮没有可用于对照的论文。" if len(failed) == len(queries) else ""
    if reviewed or state.get("interleave_results"):
        papers = (paper for rank in range(max(map(len, batches), default=0)) for batch in batches for paper in batch[rank:rank+1])
    else:
        papers = (paper for batch in batches for paper in batch)
    candidates = []
    merge_papers(candidates, papers)
    return {"candidates": candidates, "failed_queries": failed, "search_timed_out": timed_out,
            "search_attempts": attempts, "search_note": note}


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


def search_summary(attempts):
    labels = {"ok": "候选", "empty": "无符合条件的结果", "error": "请求失败", "skipped": "本轮限流跳过"}
    lines = []
    for attempt in attempts:
        for record in (attempt, attempt.get("retry")):
            if record and record["sources"]:
                sources = "、".join(
                    f"{entry['source']} {entry['count']} 篇" if entry["status"] == "ok"
                    else f"{entry['source']} {labels[entry['status']]}"
                    + (f"（{entry['reason']}）" if entry.get("reason") else "")
                    for entry in record["sources"])
                query = re.sub(r"([\\\[\]\x60*_<>&])", r"\\\1", record["query"])
                lines.append(f"- 检索「{query}」· {sources}")
    return lines


def no_proxy_matches(hostname):
    raw = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    hostname = hostname.rstrip(".").casefold()
    for item in re.split(r"[\s,]+", raw):
        item = item.strip().lstrip(".").casefold()
        if not item:
            continue
        if item == "*":
            return True
        if item.startswith("*."):
            item = item[2:]
        if hostname == item or hostname.endswith("." + item):
            return True
    return False


def local_pdf_proxy(hostname):
    """Respect explicit proxy settings. Only fall back to the Windows loopback proxy."""
    if no_proxy_matches(hostname):
        return ""
    explicit = next((os.environ.get(k, "").strip()
                     for k in ("https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY")
                     if os.environ.get(k, "").strip()), "")
    raw = explicit
    if not raw and os.name == "nt":
        from urllib.request import getproxies_registry, proxy_bypass_registry
        try:
            if proxy_bypass_registry(hostname):
                return ""
            raw = getproxies_registry().get("https", "").strip()
        except (OSError, ValueError):
            return ""
    if not raw:
        return ""
    try:
        proxy = urlsplit(raw if "://" in raw else "http://" + raw)
        if (proxy.scheme not in ("http", "https") or not proxy.hostname or proxy.port == 0
                or proxy.username is not None or proxy.password is not None
                or proxy.path not in ("", "/") or proxy.query or proxy.fragment):
            return ""
        if proxy.hostname.casefold() != "localhost" and not ip_address(proxy.hostname).is_loopback:
            return ""
    except ValueError:
        return ""
    return proxy.geturl()


def loopback_https_proxy_for(hostname):
    return bool(local_pdf_proxy(hostname))


def check_pdf_url(url):
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.port not in (None, 443):
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")
    try:
        addresses = getaddrinfo(parts.hostname, 443)
    except OSError as error:
        raise ValueError("无法解析 PDF 来源的域名。") from error
    fake_proxy = ""
    if not addresses:
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")
    for result in addresses:
        address = ip_address(result[4][0].split("%", 1)[0])
        if address.is_global:
            continue
        if address in FAKE_IP_NETWORK:
            fake_proxy = fake_proxy or local_pdf_proxy(parts.hostname)
            if fake_proxy:
                continue
            raise ValueError("PDF 来源使用 Fake-IP，但未检测到本机 HTTPS 代理。")
        raise ValueError("PDF 链接需要使用公开 HTTPS 地址。")

    return fake_proxy


def pdf_url_variants(url):
    value = str(url or "").strip()
    if not value:
        return []
    candidates = []
    parts = urlsplit(value)
    hostname = (parts.hostname or "").casefold()
    if hostname in ("mdpi.com", "www.mdpi.com"):
        match = re.fullmatch(r"/([^/]+)/([0-9]+)/([0-9]+)/([0-9]+)(?:/pdf)?/?", parts.path)
        if match:
            journal, volume, issue, article = match.groups()
            slug = MDPI_JOURNAL_SLUGS.get(journal, journal if re.fullmatch(r"[a-z0-9-]+", journal) else "")
            if slug:
                stem = f"{slug}-{volume}-{int(article):05d}"
                candidates.append(
                    f"https://mdpi-res.com/d_attachment/{slug}/{stem}/article_deploy/{stem}.pdf"
                )
    candidates.append(value)
    return list(dict.fromkeys(candidates))


def pdf_content_error(content, content_type=""):
    if content.startswith(b"%PDF-") and b"%%EOF" in content[-2048:]:
        return ""
    mime = (content_type or "").split(";", 1)[0].strip().casefold()
    prefix = content[:512].lstrip().lower()
    if mime in ("text/html", "application/xhtml+xml") or prefix.startswith((b"<!doctype html", b"<html", b"<")):
        return "PDF 来源返回网页或浏览器校验页。"
    if mime in ("application/json", "text/json") or prefix.startswith((b"{", b"[")):
        return "PDF 来源返回了接口数据而不是 PDF。"
    return "来源返回的内容无法识别为完整 PDF。"


def download_pdf(url, deadline=None):
    limit = 50 * 1024 * 1024
    curl = Path(os.environ["SystemRoot"]) / "System32" / "curl.exe"
    with NamedTemporaryFile(suffix=".pdf", delete=False) as temporary:
        target = Path(temporary.name)
    try:
        for attempt in range(5):
            # Apply the selected proxy to this curl transfer only, including validated redirects.
            local_proxy = check_pdf_url(url)
            proxy_args = ["--proxy", local_proxy] if local_proxy else []
            remaining = min(25, deadline - time.monotonic()) if deadline is not None else 25
            if remaining <= 0:
                raise ValueError("达到全文下载时限")
            try:
                result = subprocess.run(
                    [str(curl), "-q", *proxy_args, "--silent", "--show-error", "--proto", "=https",
                     "--proto-redir", "=https", "--compressed",
                     "--user-agent", USER_AGENT,
                     "--header", "Accept: application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
                     "--header", "Accept-Language: en-US,en;q=0.8",
                     "--max-time", str(remaining), "--max-filesize", str(limit), "--output", str(target),
                     "--write-out", "%{http_code}\n%{redirect_url}\n%{content_type}", "--", url],
                    capture_output=True, timeout=remaining + 2, check=True, encoding="utf-8", errors="replace",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except (OSError, subprocess.SubprocessError) as error:
                raise ValueError("PDF 下载失败，请检查来源、网络或文件大小（上限 50 MB）。") from error
            status, _, metadata = result.stdout.partition("\n")
            redirect, _, content_type = metadata.partition("\n")
            status = status.strip()
            if status.startswith("3") and redirect:
                url = redirect
                continue
            if status != "200":
                raise ValueError(f"PDF 来源返回 HTTP {status}。")
            content = target.read_bytes()
            error = pdf_content_error(content, content_type)
            if error:
                raise ValueError(error)
            return content
        raise ValueError("PDF 链接重定向次数过多。")
    finally:
        target.unlink(missing_ok=True)


def public_pdf_locations(identifier, deadline):
    doi = normalized_doi(identifier)
    if not doi and not re.fullmatch(r"W[0-9]+", identifier):
        return []
    remaining = min(6, deadline - time.monotonic())
    if remaining <= 0:
        return []
    params = {"select": "best_oa_location,locations"}
    if doi:
        params["select"] += ",doi"
    if os.environ.get("OPENALEX_API_KEY"):
        params["api_key"] = os.environ["OPENALEX_API_KEY"]
    work_id = "https://doi.org/" + quote(doi, safe="/") if doi else identifier
    request = Request(f"https://api.openalex.org/works/{work_id}?{urlencode(params)}")
    try:
        with urlopen(request, timeout=remaining) as response:
            work = json.loads(response.read(2_000_000))
        if doi and normalized_doi(work.get("doi") or "") != doi:
            return []
        return [location["pdf_url"] for location in [work.get("best_oa_location"), *work.get("locations", [])]
                if isinstance(location, dict) and location.get("is_oa") and isinstance(location.get("pdf_url"), str)]
    except (OSError, ValueError, TypeError, AttributeError):
        return []


def unpaywall_locations(identifier, deadline):
    doi = normalized_doi(identifier)
    email = os.environ.get("UNPAYWALL_EMAIL") or os.environ.get("AUTOLOOP_UNPAYWALL_EMAIL")
    if not doi or not email:
        return []
    remaining = min(8, deadline - time.monotonic())
    if remaining <= 0:
        return []
    try:
        data = search_json(
            "https://api.unpaywall.org/v2/" + quote(doi, safe=""),
            {"email": email},
            remaining,
        )
    except (OSError, RuntimeError, ValueError):
        return []
    locations = [data.get("best_oa_location"), *(data.get("oa_locations") or [])]
    return list(dict.fromkeys(
        location.get("url_for_pdf") or location.get("url")
        for location in locations
        if isinstance(location, dict) and location.get("is_oa", True)
        and (location.get("url_for_pdf") or location.get("url"))
    ))


def semantic_open_locations(paper, deadline):
    doi = normalized_doi(paper.get("doi") or "")
    if not doi:
        return []
    remaining = min(8, deadline - time.monotonic())
    if remaining <= 0:
        return []
    try:
        data = search_json(
            "https://api.semanticscholar.org/graph/v1/paper/DOI:" + quote(doi, safe=""),
            {"fields": "openAccessPdf"},
            remaining,
        )
    except (OSError, RuntimeError, ValueError):
        return []
    url = (data.get("openAccessPdf") or {}).get("url")
    return [url] if url else []


def arxiv_locations(paper, deadline):
    doi = normalized_doi(paper.get("doi") or "")
    urls = []
    if doi.startswith("10.48550/arxiv."):
        arxiv_id = doi.split("arxiv.", 1)[-1]
        if re.fullmatch(r"[0-9]{4}\.[0-9]{4,5}(?:v[0-9]+)?", arxiv_id):
            urls.append(f"https://arxiv.org/pdf/{arxiv_id}.pdf")
    title = " ".join((paper.get("title") or "").split())
    remaining = min(8, deadline - time.monotonic())
    if title and remaining > 0:
        try:
            rows = arxiv_papers(f'ti:"{title.replace(chr(34), "")}"', 3, remaining, None)
        except (OSError, RuntimeError, ValueError, QueryRejected):
            rows = []
        for row in rows:
            if paper_identity(row["title"]) == paper_identity(title):
                urls.append(row.get("pdf_url") or "")
    return list(dict.fromkeys(url for url in urls if url))


def europepmc_locations(identifier, deadline):
    doi = normalized_doi(identifier)
    if not doi:
        return []
    remaining = min(8, deadline - time.monotonic())
    if remaining <= 0:
        return []
    try:
        data = search_json(
            "https://www.ebi.ac.uk/europepmc/webservices/rest/search",
            {"query": f'DOI:"{doi}"', "format": "json", "resultType": "core", "pageSize": 5},
            remaining,
        )
    except (OSError, RuntimeError, ValueError):
        return []
    urls = []
    for item in (data.get("resultList") or {}).get("result") or []:
        full_text = (item.get("fullTextUrlList") or {}).get("fullTextUrl") or []
        if isinstance(full_text, dict):
            full_text = [full_text]
        for row in full_text:
            if isinstance(row, dict) and row.get("documentStyle") == "pdf" and row.get("url"):
                urls.append(row["url"])
    return list(dict.fromkeys(urls))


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
    doi = normalized_doi(paper.get("doi") or "")
    identifier = paper.get("openalex_id") or (paper["id"] if paper["id"].startswith("W") else doi)
    for sources in (lambda: [initial], lambda: public_pdf_locations(identifier, deadline)):
        for original in dict.fromkeys(filter(None, sources())):
            for url in pdf_url_variants(original):
                if url in tried or len(tried) >= 8 or time.monotonic() >= deadline:
                    continue
                tried.add(url)
                try:
                    content = download_pdf(url, deadline)
                    inspect_pdf(content)
                    return content, url
                except ValueError as error:
                    failures.append(str(error))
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
    resolvers = (
        ("Unpaywall", lambda: unpaywall_locations(doi, deadline) if doi else []),
        ("Semantic Scholar", lambda: semantic_open_locations(paper, deadline)),
        ("arXiv", lambda: arxiv_locations(paper, deadline)),
        ("Europe PMC", lambda: europepmc_locations(doi, deadline) if doi else []),
    )
    for label, finder in resolvers:
        if time.monotonic() >= deadline or len(tried) >= 8:
            break
        try:
            urls = finder()
        except (OSError, ValueError, RuntimeError, TypeError, AttributeError):
            urls = []
        if not urls:
            failures.append(f"{label} 未找到开放全文")
            continue
        for original in dict.fromkeys(urls):
            for url in pdf_url_variants(original):
                if url in tried or len(tried) >= 8 or time.monotonic() >= deadline:
                    continue
                tried.add(url)
                try:
                    content = download_pdf(url, deadline)
                    inspect_pdf(content)
                    return content, url
                except ValueError as error:
                    failures.append(str(error))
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
    openalex_id = paper.get("openalex_id") or paper["id"]
    return {
        "itemType": "preprint" if is_preprint else "journalArticle",
        "title": paper["title"], "creators": creators, "DOI": paper["doi"],
        "date": paper["date"], "abstractNote": paper["abstract"], "url": source_url(paper),
        "extra": f"OpenAlex: {openalex_id}" if openalex_id.startswith("W") else f"Autoloop: {paper['id']}",
        "collections": [collection],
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
            "OpenAlex: " + (paper.get("openalex_id") or paper["id"]) in (data.get("extra") or "").splitlines()
            or "Autoloop: " + paper["id"] in (data.get("extra") or "").splitlines()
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
    content, _ = download_open_pdf(paper, time.monotonic() + 45, lambda _: None)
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
    prefix.extend(search_summary(state.get("search_attempts", [])))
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
