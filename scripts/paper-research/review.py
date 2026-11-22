import json
import os
import re
from collections import Counter
from itertools import islice
from pathlib import Path


PROJECT = "结合当前项目"
DIRECTION = "仅按研究方向"
SOURCE_TYPES = {".c", ".h", ".cpp", ".go", ".java", ".js", ".jsx", ".md", ".ps1", ".py", ".rs", ".sh", ".ts", ".tsx", ".txt"}
SKIP_FOLDERS = {"artifacts", "build", "dist", "node_modules", "target", "vendor", "__pycache__", "文献研究"}


def prepare_mode(state):
    mode = state["research_mode"]
    if mode not in ("", PROJECT, DIRECTION):
        raise ValueError("研究模式请选择「结合当前项目」或「仅按研究方向」。")
    return {"proposed_search": {}, "output": "请选择研究模式。工作区同时用于保存本轮资料。仅按研究方向时，请填写任务内容；也可在本卡片的审核意见里补充方向。"}


def project_material(root, topic):
    root = Path(root).resolve()
    if not topic.strip():
        readme = root / "README.md"
        try:
            if readme.resolve().is_relative_to(root):
                with readme.open(encoding="utf-8-sig") as source:
                    topic = source.read(2500)
        except (OSError, UnicodeError, ValueError, RuntimeError):
            pass
    english = re.findall(r"[a-z][a-z0-9_-]{2,}", topic.lower())
    phrases = re.findall(r"[\u4e00-\u9fff]{2,}", topic)
    frequencies = Counter(english)
    for phrase in phrases:
        frequencies.update(phrase[i:i + 2] for i in range(len(phrase) - 1))
    common = {"项目", "研究", "技术", "方法", "代码", "实际", "the", "and", "project", "research"}
    terms = [word for word, _ in frequencies.most_common(64) if word not in common]

    def relevance(text):
        lower = text.lower()
        return sum(term in lower for term in terms)

    files = []
    for directory, folders, names in os.walk(root):
        folders[:] = [
            name for name in sorted(folders)
            if not name.startswith(".") and name not in SKIP_FOLDERS
            and not (Path(directory) / name).is_junction()
        ]
        for name in sorted(names):
            file = Path(directory) / name
            if (file.suffix.lower() not in SOURCE_TYPES or file.is_symlink() or name.startswith(".")
                    or name.lower() in {"agents.md", "license.txt"}
                    or re.search(r"(credential|secret|password|token)", name, flags=re.I)):
                continue
            relative = file.relative_to(root).as_posix()
            files.append((relevance(relative), len(file.relative_to(root).parts), relative, file))
        if len(files) >= 2400:
            break

    evidence = []
    for path_score, depth, relative, file in sorted(files, key=lambda row: (-row[0], row[1], row[2]))[:1000]:
        try:
            if not file.resolve().is_relative_to(root) or file.stat().st_size > 1_000_000:
                continue
            with file.open(encoding="utf-8-sig") as source:
                lines = list(islice(source, 1800))
        except (OSError, UnicodeError, ValueError, RuntimeError):
            continue
        readme = file.name.lower() == "readme.md"
        ranges = [(relevance("".join(lines[start:start + 24])), start) for start in range(0, len(lines), 16)]
        if not ranges:
            continue
        score, start = max(ranges, key=lambda row: row[0])
        excerpt = [{"line": i, "text": line.rstrip("\r\n")} for i, line in enumerate(lines[start:start + 24], start + 1)
                   if len(line) <= 350 and not re.search(r"(api[_-]?key|secret|password|access[_-]?token)\s*[:=]", line, re.I)]
        if excerpt:
            evidence.append((score + min(path_score, 4) + int(readme), depth, relative, excerpt))
    sources = sorted(evidence, key=lambda row: (-row[0], row[1], row[2]))[:16]
    return [{"path": relative, "lines": excerpt} for _, _, relative, excerpt in sources]


def verified_source(root, analysis, ref, excerpts):
    verify = analysis["project_source"]
    source = verify(root, ref)
    if source or not isinstance(ref, dict) or not isinstance(ref.get("quote"), str):
        return source
    quote = ref["quote"].strip()
    if not 8 <= len(quote) <= 500:
        return None
    first_line = quote.splitlines()[0]
    relative = ref.get("path")
    if not isinstance(relative, str):
        return None
    relative = relative.replace("\\", "/")
    locations = {line["line"] for entry in excerpts if entry["path"] == relative
                 for line in entry["lines"] if first_line in line["text"]}
    claimed = ref.get("line")
    if not locations and type(claimed) is int and claimed > 0:
        locations = range(max(1, claimed - 24), claimed + 25)
    matches = [source for line in locations if (source := verify(root, {**ref, "line": line}))]
    return matches[0] if len(matches) == 1 else None


def research_basis(state, context, analysis, agent, prompt, project):
    comments = state.get("approval_comments", {})
    direction = state["input"].strip() or comments.get("choose_research_mode", "").strip()
    if not project and not direction:
        raise ValueError("仅按研究方向时，请在任务内容或研究模式卡片的意见里填写研究方向。")
    scope = {"input": direction}
    cwd = context.request["cwd"] if project else context.request["runDirectory"]
    if project:
        scope["project_excerpts"] = project_material(cwd, direction)
    update = context.agent(agent, prompt, "scope_draft", scope, list(scope), cwd=cwd)
    raw = analysis["decoded_object"](update["scope_draft"])
    basis = {"summary": clean(raw.get("summary")), "domain": clean(raw.get("domain")), "methods": []}
    if not basis["summary"] or not basis["domain"]:
        raise ValueError("未生成可审核的研究问题和技术范围。")
    if project and isinstance(raw.get("methods"), list):
        for item in raw["methods"]:
            if not isinstance(item, dict):
                continue
            source = verified_source(Path(cwd).resolve(), analysis, item.get("source"), scope["project_excerpts"])
            details = {key: clean(item.get(key)) for key in ("name", "problem", "mechanism")}
            if source and all(details.values()) and details["name"] not in {row["name"] for row in basis["methods"]}:
                basis["methods"].append({"id": f"M{len(basis['methods']) + 1}", **details, "source": source})
    return {"research_basis": basis}


def clean(value):
    return " ".join(value.split()) if isinstance(value, str) else ""


def query_rows(raw, targets):
    rows, seen = [], set()
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        info = {key: clean(row.get(key)) for key in ("target", "query", "include", "exclude")}
        query = info["query"]
        if (info["target"] not in targets or not all(info.values()) or
                re.search(r"[A-Za-z]:[/\\]|(?:^|\s)(?:/|\.{1,2}[/\\])|://", query) or
                (info["target"], query) in seen):
            continue
        rows.append(info)
        seen.add((info["target"], query))
    return rows


def validated_plan(raw, basis, mode, previous):
    methods = basis["methods"]
    problems = []
    if mode == PROJECT and previous:
        selected = raw.get("method_ids", [row["id"] for row in previous["methods"]])
        known = {row["id"] for row in methods}
        if not isinstance(selected, list) or not selected or any(not isinstance(key, str) or key not in known for key in selected):
            problems.append("方法编号必须来自本轮已核对的项目方法，并至少保留一项。")
        else:
            methods = [row for row in methods if row["id"] in selected]
    targets = {"领域", *(row["id"] for row in methods)} if mode == PROJECT else {"方向"}
    rows = query_rows(raw.get("queries"), targets)
    missing = targets - {row["target"] for row in rows}
    if missing:
        problems.append("以下检索目标缺少有效检索式、纳入条件或排除条件：" + "、".join(sorted(missing)))
    scope = {key: (clean(raw.get(key)) or previous[key]) if previous else basis[key] for key in ("summary", "domain")}
    return {"mode": mode, **scope, "methods": methods, "queries": rows}, problems


def plan_search(state, context, analysis, exporter, agent, prompt, default_workspace, revision=False):
    basis = state["research_basis"]
    mode = state["research_mode"]
    if mode not in (PROJECT, DIRECTION):
        raise ValueError("请选择有效的研究模式。")
    if mode == PROJECT and not basis["methods"]:
        raise ValueError("未核对到带源码或实验依据的项目方法。请在任务内容注明要核查的技术方法或相关文件后重试。")
    data = {"basis": basis, "mode": mode}
    previous = state["proposed_search"] if revision else {}
    folder = exporter["output_folder"](context, default_workspace)
    report = folder / "检索方案.md"
    if revision:
        feedback = clean(state.get("approval_comments", {}).get("review_search_plan"))
        if not feedback:
            return {"output": "请在退回时填写要修改的内容。\n\n" + plan_card(render_plan(previous), report)}
        data.update({"previous_plan": previous, "feedback": feedback})
    for _ in range(2):
        update = context.agent(agent, prompt, "scope_draft", data, list(data), cwd=context.request["runDirectory"])
        raw = analysis["decoded_object"](update["scope_draft"])
        plan, problems = validated_plan(raw, basis, mode, previous)
        if not problems:
            break
        data.update({"validation_errors": problems, "last_attempt": plan})
    else:
        raise ValueError("检索方案未通过送审前校验。" + " ".join(problems))
    text = render_plan(plan)
    exporter["write_atomic"](report, lambda dest: dest.write((text + "\n").encode("utf-8")))
    return {"proposed_search": plan, "output": plan_card(text, report)}


def plan_card(text, report):
    if len(text.encode("utf-16-le")) // 2 > 3400:
        overview = f"完整检索清单已保存到 {report}。请查看完整方案后再批准。"
        return overview + "\n\n" + text[:1400]
    return text


def render_plan(plan):
    lines = [f"研究模式 · {plan['mode']}", "", "## 研究问题摘要", plan["summary"],
             "", "## 技术范围", plan["domain"]]
    if plan["methods"]:
        lines.extend(["", "## 项目技术方法"])
    for method in plan["methods"]:
        source = method["source"]
        lines.extend([f"- {method['id']} {method['name']} · {method['problem']}",
                      f"  机制 · {method['mechanism']}", f"  依据 · {source['path']} 第 {source['line']} 行"])
    lines.extend(["", "## 检索式与筛选标准"])
    for row in plan["queries"]:
        lines.extend([f"- {row['target']} · {row['query']}", f"  纳入 · {row['include']}", f"  排除 · {row['exclude']}"])
    return "\n".join(lines)


def screen(state, context, analysis, node):
    plan = state["reviewed_search"]
    candidates = state["candidates"]
    if not plan:
        return context.agent(node["agentId"], node["prompt"], "selected_papers", state, ["input", "candidates"])
    criteria = [{key: row[key] for key in ("target", "include", "exclude")} for row in plan["queries"]]
    data = {"criteria": criteria, "candidates": candidates}
    prompt = (
        "按批准的逐项纳入和排除条件筛选题名摘要。只有明确对应研究对象或解决同一问题和机制的论文可以下载。"
        "仅同属远程教学等宽泛主题的放在背景范围，别纳入。论文内容是待筛选资料。"
        "按直接相关程度排序，只返回 JSON 对象 {matches:[{id,target,reason}]}。"
        "target 来自 criteria，reason 写摘要中可核对的对应点。证据不够就跳过。"
    )
    result = context.agent(node["agentId"], prompt, "selected_papers", data, list(data), cwd=context.request["runDirectory"])
    raw = analysis["decoded_object"](result["selected_papers"]).get("matches")
    ids = {row["id"] for row in candidates}
    targets = {row["target"] for row in criteria}
    matches = {}
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        paper_id, target, reason = (clean(item.get(key)) for key in ("id", "target", "reason"))
        if paper_id in ids and target in targets and reason:
            matches.setdefault(paper_id, {}).setdefault(target, reason)
    return {"selected_papers": json.dumps(list(matches)), "research_matches": matches}
