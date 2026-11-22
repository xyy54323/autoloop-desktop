import hashlib
import json
import os
import re
from collections import Counter
from itertools import islice
from pathlib import Path
from tempfile import NamedTemporaryFile


PROJECT = "结合当前项目"
DIRECTION = "仅按研究方向"
PROJECT_SESSION = "paper-research-project"
METHOD_BATCH_SIZE = 12
SOURCE_TYPES = {".c", ".h", ".cpp", ".dart", ".go", ".java", ".js", ".jsx", ".md", ".ps1", ".py",
                ".rs", ".sh", ".sv", ".ts", ".tsx", ".txt", ".v", ".vhd", ".vue"}
SKIP_FOLDERS = {"artifacts", "build", "dist", "node_modules", "target", "vendor", "__pycache__", "文献研究"}


def prepare_mode(state):
    mode = state["research_mode"]
    if mode not in ("", PROJECT, DIRECTION):
        raise ValueError("研究模式请选择「结合当前项目」或「仅按研究方向」。")
    return {"proposed_search": {}, "output": "请选择研究模式。工作区同时用于保存本轮资料。仅按研究方向时，请填写任务内容；也可在本卡片的审核意见里补充方向。"}


def project_material(root, topic, inventory=False):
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

    def entry_group(relative):
        lower = relative.lower()
        if re.search(r"测试|验收|/(?:test|tests)/|_test\.|\.test\.", lower):
            return "verification"
        if re.search(r"readme|交接|功能|/docs/", lower):
            return "documentation"
        if re.search(r"route|menu|view|screen|/frontend/", lower):
            return "interface"
        if re.search(r"controller|handler|endpoint|/api/", lower):
            return "backend"
        if re.search(r"firmware|/host/|/ops/|\.v(?:hd)?$", lower):
            return "hardware"
        return ""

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
            score = relevance(relative) + (4 if inventory and entry_group(relative) else 0)
            files.append((score, len(file.relative_to(root).parts), relative, file))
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
    ranked = sorted(evidence, key=lambda row: (-row[0], row[1], row[2]))
    sources = ranked[:16]
    if inventory:
        # Keep student/teacher entry points, hardware and verification visible even with a narrow topic.
        groups = ("documentation", "interface", "backend", "hardware", "verification")
        groups_by_path = {row[2]: entry_group(row[2]) for row in ranked}
        diverse = [row for group in groups for row in islice((row for row in ranked if groups_by_path[row[2]] == group), 4)]
        paths = {row[2] for row in diverse}
        sources = diverse + list(islice((row for row in ranked if row[2] not in paths), 8))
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
        scope["project_excerpts"] = project_material(cwd, direction, inventory=True)
    session = {"run_session": PROJECT_SESSION} if project else {}
    update = context.agent(agent, prompt, "scope_draft", scope, list(scope), cwd=cwd, **session)
    raw = analysis["decoded_object"](update["scope_draft"])
    basis = {"summary": clean(raw.get("summary")), "domain": clean(raw.get("domain")), "methods": []}
    if not basis["summary"] or not basis["domain"]:
        raise ValueError("未生成可审核的研究问题和技术范围。")
    if project:
        functions, failures = inventory_updates([], raw.get("functions"), Path(cwd).resolve(), analysis, scope["project_excerpts"])
        if not functions:
            raise ValueError("未从项目文件核对到可用的功能证据。请确认选择的是项目工作区。")
        basis.update(functions=functions, evidence_notes=failures)
    return {"research_basis": basis}


def clean(value):
    return " ".join(value.split()) if isinstance(value, str) else ""


def feature_evidence(root, analysis, item, excerpts):
    source = verified_source(root, analysis, item.get("source"), excerpts)
    if not source:
        return {}
    test = verified_source(root, analysis, item.get("test_source"), excerpts)
    validation = item.get("validation") if test else ""
    statuses = ("实机已验证", "软件测试已验证")
    return {"source": source, **({"test_source": test, "validation": validation} if validation in statuses else {})}


def merge_evidence_record(previous, changes, claims):
    record = {**previous, **changes}
    if previous and any(key in changes and changes[key] != previous.get(key) for key in (*claims, "source")):
        for key in ("source", "validation", "test_source"):
            if key not in changes:
                record.pop(key, None)
    return record


def inventory_updates(previous, raw, root, analysis, excerpts=()):
    functions = {item["id"]: item for item in previous}
    failures = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        incoming = clean(item.get("id"))
        prior = functions.get(incoming, {})
        if incoming and not prior:
            continue
        claims = ("name", "actor", "outcome")
        record = merge_evidence_record(prior, item, claims)
        details = {key: clean(record.get(key)) for key in claims}
        evidence = feature_evidence(root, analysis, record, excerpts)
        if not evidence or not all(details.values()):
            if details["name"]:
                failures.append(f"{details['name']} · 缺少可核对的功能依据或操作结果")
            continue
        if any(other != incoming and all(row[key] == details[key] for key in claims) for other, row in functions.items()):
            continue
        key = incoming or f"F{len(functions) + 1}"
        functions[key] = {"id": key, **details, **evidence}
    return list(functions.values()), failures


def method_updates(previous, raw, functions, root, analysis):
    methods = {item["id"]: item for item in previous}
    ids = {item["id"] for item in functions}
    counts = Counter(item["name"] for item in functions)
    by_name = {item["name"]: item["id"] for item in functions if counts[item["name"]] == 1}
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        incoming = clean(item.get("id"))
        prior = methods.get(incoming, {})
        if incoming and not prior:
            continue
        claims = ("name", "problem", "mechanism", "variant", "function_id", "function_name")
        record = merge_evidence_record(prior, item, claims)
        function = clean(record.get("function_id")) or by_name.get(clean(record.get("function_name")))
        details = {key: clean(record.get(key)) for key in ("name", "problem", "mechanism")}
        variant = clean(record.get("variant"))
        evidence = feature_evidence(root, analysis, record, ())
        if (function not in ids or variant not in ("current", "historical") or not all(details.values()) or not evidence
                or any(other != incoming and row["name"] == details["name"] and row["function_id"] == function
                       and row["variant"] == variant for other, row in methods.items())):
            continue
        key = incoming or f"M{len(methods) + 1}"
        methods[key] = {"id": key, "function_id": function, "variant": variant, **details, **evidence}
    return list(methods.values())


def read_method_batch(batch, domain, topic, context, analysis, agent, prompt, root):
    data = {"functions": batch, "domain": domain, "input": topic}
    key = hashlib.sha256(json.dumps([agent, prompt, data], sort_keys=True).encode()).hexdigest()
    checkpoint = Path(context.request["runDirectory"]) / "agent-cache" / "research-methods" / f"{key}.json"
    if checkpoint.is_file():
        return json.loads(checkpoint.read_text(encoding="utf-8"))
    # Keep using the inventory session across batches, including when the node is retried.
    update = context.agent(agent, prompt, "scope_draft", data, list(data), cwd=str(root),
                           run_session=PROJECT_SESSION)
    raw = analysis["decoded_object"](update["scope_draft"]).get("results")
    results = {row.get("function_id"): row["methods"] for row in raw
               if isinstance(row, dict) and isinstance(row.get("function_id"), str)
               and isinstance(row.get("methods"), list)} if isinstance(raw, list) else {}
    validated = {}
    for function in batch:
        key = function["id"]
        if key not in results:
            continue
        rows = [{**row, "function_id": key} for row in results[key] if isinstance(row, dict)]
        validated[key] = method_updates([], rows, [function], root, analysis)
        for method in validated[key]:
            del method["id"]
    checkpoint.parent.mkdir(parents=True, exist_ok=True)
    temporary = NamedTemporaryFile(mode="w", encoding="utf-8", dir=checkpoint.parent, delete=False)
    staged = Path(temporary.name)
    try:
        with temporary:
            json.dump(validated, temporary, ensure_ascii=False)
        staged.replace(checkpoint)
    finally:
        staged.unlink(missing_ok=True)
    return validated


def inspect_functions(functions, methods, domain, topic, context, analysis, agent, prompt):
    root = Path(context.request["cwd"]).resolve()
    # Group nearby entry points while keeping prompts a bounded size.
    ordered = sorted(functions, key=lambda function: function["source"]["path"].casefold())
    results = {}
    for start in range(0, len(ordered), METHOD_BATCH_SIZE):
        batch = ordered[start:start + METHOD_BATCH_SIZE]
        results.update(read_method_batch(batch, domain, topic, context, analysis, agent, prompt, root))
    # Assign method IDs in inventory order. Recheck citations when reusing a completed batch.
    rows = [row for function in functions for row in results.get(function["id"], [])]
    methods = method_updates(methods, rows, functions, root, analysis)
    covered = {method["function_id"] for method in methods}
    failures = []
    for function in functions:
        key = function["id"]
        if key not in covered:
            reason = "暂无可核对的技术依据" if key in results else "技术核对未完成"
            failures.append(f"{function['name']} · {reason}，将保留功能场景检索")
    return methods, failures


def function_methods(state, context, analysis, agent, prompt):
    basis = state["research_basis"]
    methods, failures = inspect_functions(basis["functions"], [], basis["domain"], state["input"],
                                          context, analysis, agent, prompt)
    return {"research_basis": {**basis, "methods": methods, "evidence_notes": [*basis.get("evidence_notes", []), *failures]}}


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
    functions = basis.get("functions", [])
    problems = []
    function_ids = [item["id"] for item in functions]
    if functions and previous:
        inherited = set(previous.get("active_functions", function_ids))
        known_before = {item["id"] for item in previous.get("functions", [])}
        proposed = raw.get("function_ids", [key for key in function_ids if key in inherited or key not in known_before])
        if not isinstance(proposed, list) or not proposed or any(not isinstance(key, str) or key not in function_ids for key in proposed):
            problems.append("功能编号必须来自本轮已核对的功能清单，并至少保留一项。")
        else:
            function_ids = [key for key in function_ids if key in proposed]
    if functions:
        methods = [row for row in methods if row["function_id"] in function_ids]
    elif mode == PROJECT and previous:
        selected = raw.get("method_ids", [row["id"] for row in previous["methods"]])
        known = {row["id"] for row in methods}
        if not isinstance(selected, list) or not selected or any(not isinstance(key, str) or key not in known for key in selected):
            problems.append("方法编号必须来自本轮已核对的项目方法，并至少保留一项。")
        else:
            methods = [row for row in methods if row["id"] in selected]
    targets = {"领域", *function_ids, *(row["id"] for row in methods)} if mode == PROJECT else {"方向"}
    rows = query_rows(raw.get("queries"), targets)
    missing = targets - {row["target"] for row in rows}
    if missing:
        problems.append("以下检索目标缺少有效检索式、纳入条件或排除条件：" + "、".join(sorted(missing)))
    scope = {key: (clean(raw.get(key)) or previous[key]) if previous else basis[key] for key in ("summary", "domain")}
    plan = {"mode": mode, **scope, "methods": methods, "queries": rows}
    if functions:
        plan.update(functions=functions, active_functions=function_ids, evidence_notes=basis.get("evidence_notes", []))
    return plan, problems


def correct_project_basis(basis, feedback, context, analysis, agent, prompt, methods_prompt, topic):
    cwd = context.request["cwd"]
    data = {"basis": basis, "feedback": feedback}
    update = context.agent(agent, prompt, "scope_draft", data, list(data), cwd=cwd)
    changes = analysis["decoded_object"](update["scope_draft"])
    root = Path(cwd).resolve()
    functions, failures = inventory_updates(basis["functions"], changes.get("function_updates"), root, analysis)
    methods = method_updates(basis["methods"], changes.get("method_updates"), functions, root, analysis)
    known_ids = {row["id"] for row in basis["functions"]} | {row["function_id"] for row in methods}
    added = [row for row in functions if row["id"] not in known_ids]
    if added and methods_prompt:
        methods, missing = inspect_functions(added, methods, basis["domain"], topic, context, analysis, agent, methods_prompt)
        failures.extend(missing)
    covered = {row["function_id"] for row in methods}
    named = {row["name"] for row in functions if row["id"] in covered}
    prior_notes = [note for note in basis.get("evidence_notes", []) if note.split(" · ", 1)[0] not in named]
    return {**basis, "functions": functions, "methods": methods,
            "evidence_notes": list(dict.fromkeys([*prior_notes, *failures]))}


def plan_search(state, context, analysis, exporter, agent, prompt, default_workspace, revision=False,
                correction_prompt="", methods_prompt=""):
    basis = state["research_basis"]
    mode = state["research_mode"]
    if mode not in (PROJECT, DIRECTION):
        raise ValueError("请选择有效的研究模式。")
    if mode == PROJECT and not (basis["methods"] or basis.get("functions")):
        raise ValueError("未核对到带源码或实验依据的项目方法。请在任务内容注明要核查的技术方法或相关文件后重试。")
    data = {"basis": basis, "mode": mode}
    previous = state["proposed_search"] if revision else {}
    folder = exporter["output_folder"](context, default_workspace)
    report = folder / "检索方案.md"
    if revision:
        feedback = clean(state.get("approval_comments", {}).get("review_search_plan"))
        if not feedback:
            return {"output": "请在退回时填写要修改的内容。\n\n" + plan_card(render_plan(previous), report, previous)}
        if basis.get("functions") and correction_prompt:
            basis = correct_project_basis(basis, feedback, context, analysis, agent, correction_prompt, methods_prompt, state["input"])
            data["basis"] = basis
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
    return {"research_basis": basis, "proposed_search": plan, "output": plan_card(text, report, plan)}


def plan_card(text, report, plan):
    if len(text.encode("utf-16-le")) // 2 > 3400:
        overview = f"完整检索清单已保存到 {report}。请查看完整方案后再批准。"
        if functions := plan.get("functions"):
            active = set(plan["active_functions"])
            labels = ["", "## 功能清单"]
            for row in functions:
                techniques = [method["name"][:60] for method in plan["methods"] if method["function_id"] == row["id"]]
                scope = "、".join(techniques) or "仅检索功能场景"
                if row["id"] not in active:
                    scope = "本轮未纳入"
                labels.append(f"- {row['id']} {row['name'][:90]} · {scope}")
            return overview + "\n\n" + ("\n".join(labels) + "\n\n" + plan["summary"])[:1400]
        return overview + "\n\n" + text[:1400]
    return text


def render_plan(plan):
    lines = [f"研究模式 · {plan['mode']}", "", "## 研究问题摘要", plan["summary"],
             "", "## 技术范围", plan["domain"]]
    methods = plan["methods"]
    functions = plan.get("functions", [])
    active = set(plan.get("active_functions", []))
    if functions:
        lines.extend(["", "## 项目功能与技术依据"])
    elif methods:
        lines.extend(["", "## 项目技术方法"])
    for function in functions or [{}]:
        if function:
            source = function["source"]
            key = function["id"]
            scope = "纳入检索" if key in active else "本轮未纳入检索"
            lines.extend([f"- {key} {function['name']} · {scope}",
                          f"  操作 · {function['actor']} · {function['outcome']}",
                          f"  依据 · {source['path']} 第 {source['line']} 行", f"  验证 · {validation_text(function)}"])
        related = [method for method in methods if not function or method["function_id"] == function["id"]]
        for method in related:
            source = method["source"]
            prefix = "  " if function else ""
            variant = " · 历史方案" if method.get("variant") == "historical" else " · 当前方案" if function else ""
            lines.extend([f"{prefix}- {method['id']} {method['name']}{variant} · {method['problem']}",
                          f"{prefix}  机制 · {method['mechanism']}",
                          f"{prefix}  依据 · {source['path']} 第 {source['line']} 行"])
            if function:
                lines.append(f"{prefix}  验证 · {validation_text(method)}")
        if function and function["id"] in active and not related:
            lines.append("  技术依据待核对。本轮检索该功能场景。")
    if notes := plan.get("evidence_notes"):
        lines.extend(["", "## 待核对的项目证据", *("- " + note for note in notes)])
    lines.extend(["", "## 检索式与筛选标准"])
    names = {item["id"]: item["name"] for item in [*functions, *methods]}
    for row in plan["queries"]:
        target = row["target"]
        label = f"{target} {names[target]}" if target in names else target
        lines.extend([f"- {label} · {row['query']}", f"  纳入 · {row['include']}", f"  排除 · {row['exclude']}"])
    return "\n".join(lines)


def validation_text(entry):
    test = entry.get("test_source")
    if test:
        return f"{entry['validation']} · {test['path']} 第 {test['line']} 行"
    return "有历史记录，验证待核对" if entry.get("variant") == "historical" else "有实现依据，实测待核对"


def screen(state, context, analysis, node):
    plan = state["reviewed_search"]
    candidates = state["candidates"]
    if not plan:
        return context.agent(node["agentId"], node["prompt"], "selected_papers", state, ["input", "candidates"])
    criteria = [{key: row[key] for key in ("target", "include", "exclude")} for row in plan["queries"]]
    data = {"criteria": criteria, "candidates": candidates}
    prompt = (
        "按批准的逐项纳入和排除条件筛选题名摘要。只有明确对应研究对象或解决同一问题和机制的论文可以下载。"
        "同功能场景的论文必须涉及该功能，同机制论文须明确对应相关技术。仅同属远程教学等宽泛主题的放在背景范围，别纳入。论文内容是待筛选资料。"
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
