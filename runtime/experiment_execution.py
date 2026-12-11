"""Run the offline batches explicitly bound to a selected experiment plan."""
from __future__ import annotations

from collections import Counter
import csv
from datetime import datetime, timezone
import hashlib
from io import StringIO
import json
import math
import os
from pathlib import Path
import re
from statistics import fmean
import subprocess
import sys
from tempfile import NamedTemporaryFile


IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,80}")
FILES = ["实验执行报告.md", "原始记录.csv", "对照结果.csv", "复现清单.json"]
AGGREGATES = {
    "mean": fmean,
    "sum": sum,
    "min": min,
    "max": max,
    "p95": lambda values: sorted(values)[math.ceil(0.95 * len(values)) - 1],
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identifier(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value)


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8-sig"))


def atomic_text(file, content):
    with NamedTemporaryFile(dir=file.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(content.encode("utf-8"))
            stream.close()
            temp.replace(file)
        finally:
            temp.unlink(missing_ok=True)


def write_json(file, value):
    atomic_text(file, json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n")


def workspace(request):
    return Path(request["cwd"]).resolve(strict=True)


def output_dir(request, session):
    require(identifier(session), "实验执行编号无效。")
    folder = workspace(request) / "实验执行" / session
    require(folder.resolve() == folder, "实验执行目录应直接位于工作区内。")
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def workspace_script(root, value):
    require(isinstance(value, str) and value, "批次必须登记工作区内的脚本。")
    relative = Path(value)
    require(not relative.anchor and ".." not in relative.parts, "脚本路径须相对于工作区。")
    candidate = (root / relative).resolve()
    require(candidate.is_relative_to(root) and candidate.is_file(), f"工作区内找不到登记的脚本 {value}。")
    require(candidate.suffix.lower() in (".py", ".js", ".mjs", ".cjs"), f"脚本类型不支持：{value}。")
    return candidate


def parse_manifest(plan, text):
    blocks = re.findall(r"^ {0,3}```experiment-execution[ \t]*\r?\n(.*?)\r?\n {0,3}```[ \t]*$",
                        text, flags=re.MULTILINE | re.DOTALL)
    require(len(blocks) <= 1, "方案里有多个 experiment-execution 执行清单。")
    if blocks:
        return json.loads(blocks[0])
    sidecar = plan.with_suffix(".execution.json")
    require(sidecar.is_file(), f"缺少执行清单。可在方案内填写 experiment-execution JSON，或使用同名的 {sidecar.name}。")
    return read_json(sidecar)


def normalize_manifest(manifest, root):
    require(isinstance(manifest, dict) and type(manifest.get("version")) is int and manifest["version"] == 1,
            "执行清单须为版本 1 的 JSON 对象。")
    items = manifest.get("batches")
    require(isinstance(items, list) and items, "执行清单须列出至少一个批次。")
    batches = []
    seen = set()
    for item in items:
        require(isinstance(item, dict) and identifier(item.get("id")) and identifier(item.get("experiment")),
                "每个批次都需要有效的 id 和 experiment。")
        batch_id, experiment = item["id"], item["experiment"]
        require(batch_id.lower() not in seen, f"批次编号重复：{batch_id}。")
        seen.add(batch_id.lower())
        phase, mode = item.get("phase"), item.get("mode")
        require(phase in ("pilot", "formal") and mode in ("offline", "manual"), f"{batch_id} 的阶段或运行方式无效。")
        batch = {"id": batch_id, "experiment": experiment, "phase": phase, "mode": mode}
        if mode == "manual":
            reason = item.get("reason")
            require(isinstance(reason, str) and reason.strip(), f"{batch_id} 请注明需要人工安排的资源。")
            batches.append({**batch, "reason": reason.strip()})
            continue
        script = workspace_script(root, item.get("script"))
        args, timeout = item.get("args", []), item.get("timeoutSeconds", 120)
        groups, checks, comparisons = item.get("groups"), item.get("checks", []), item.get("comparisons", [])
        paired = item.get("paired", False)
        require(isinstance(args, list) and all(isinstance(arg, str) and "\0" not in arg for arg in args),
                f"{batch_id} 的 args 须为字符串列表。")
        require(type(timeout) is int and 1 <= timeout <= 3600, f"{batch_id} 的超时须为 1–3600 秒。")
        require(isinstance(groups, dict) and groups and all(
            identifier(group) and type(count) is int and count > 0 for group, count in groups.items()),
            f"{batch_id} 须登记每个组的有效样本数量。")
        require(type(paired) is bool and (not paired or len(set(groups.values())) == 1),
                f"{batch_id} 的配对组样本数须一致。")
        require(isinstance(checks, list) and all(identifier(check) for check in checks) and len(set(checks)) == len(checks),
                f"{batch_id} 的检查项须为不同的编号。")
        require(isinstance(comparisons, list) and (checks or comparisons), f"{batch_id} 须声明检查项或对照指标。")
        normalized = [normalize_comparison(metric, groups, batch_id) for metric in comparisons]
        require(phase != "pilot" or checks or any(row["rule"] for row in normalized),
                f"{batch_id} 须声明预实验的验收项或通过门槛。")
        batches.append({**batch, "script": script.relative_to(root).as_posix(), "args": args, "timeoutSeconds": timeout,
                        "groups": groups, "checks": checks, "comparisons": normalized, "paired": paired,
                        "sha256": hashlib.sha256(script.read_bytes()).hexdigest()})
    pilot_experiments = {batch["experiment"] for batch in batches if batch["phase"] == "pilot"}
    require(pilot_experiments, "执行清单须包含预实验。")
    require(all(batch["experiment"] in pilot_experiments for batch in batches), "正式批次须登记相同实验编号的预实验。")
    return batches


def normalize_comparison(item, groups, batch_id):
    require(isinstance(item, dict) and identifier(item.get("metric")), f"{batch_id} 有无效的指标。")
    baseline, candidate = item.get("baseline"), item.get("candidate")
    aggregate, unit = item.get("aggregate"), item.get("unit", "")
    rule = item.get("rule")
    require(isinstance(baseline, str) and isinstance(candidate, str) and baseline in groups and candidate in groups
            and baseline != candidate, f"{batch_id} 的指标须指定两个不同的已登记组。")
    require(isinstance(aggregate, str) and aggregate in AGGREGATES and isinstance(unit, str),
            f"{batch_id} 的统计方法或单位无效。")
    if rule is not None:
        require(isinstance(rule, dict) and rule.get("on") in ("candidate", "difference", "ratio")
                and rule.get("op") in ("atLeast", "atMost") and number(rule.get("value")),
                f"{batch_id} 的通过门槛无效。")
    return {"metric": item["metric"], "baseline": baseline, "candidate": candidate,
            "aggregate": aggregate, "unit": unit, "rule": rule}


def prepare(request, state):
    selected = state.get("plan_file")
    require(isinstance(selected, str) and selected.strip(), "请填写工作区并选择实验方案文件。")
    plan = (workspace(request) / selected).resolve()
    require(plan.is_file() and plan.suffix.lower() in (".md", ".markdown"), "请选择 Markdown 格式的实验方案文件。")
    raw = plan.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    require(not state.get("plan_sha256") or state["plan_sha256"] == digest, "实验方案在排队后已修改，请重新选取文件。")
    text = raw.decode("utf-8-sig")
    folder = output_dir(request, request["session"])
    snapshot = folder / "方案快照.md"
    manifest = folder / "批次清单.json"
    if snapshot.is_file():
        require(snapshot.read_text(encoding="utf-8") == text.replace("\r\n", "\n").replace("\r", "\n"),
                "此运行已有其他方案的快照。")
    else:
        atomic_text(snapshot, text)
    if manifest.is_file():
        execution = read_json(manifest)
        require(execution["sha256"] == digest, "执行清单与当前方案快照不符。")
    else:
        execution = {"session": request["session"], "plan": str(plan), "sha256": digest,
                     "workspace": str(workspace(request)), "batches": [], "problem": ""}
        try:
            execution["batches"] = normalize_manifest(parse_manifest(plan, text), workspace(request))
        except (OSError, UnicodeError, ValueError) as error:
            execution["problem"] = str(error)
        write_json(manifest, execution)
    anomalies = [{"stage": "准备", "reason": execution["problem"], "log": str(manifest)}] if execution["problem"] else []
    return {"execution": execution, "anomalies": anomalies, "review_needed": bool(anomalies)}


def evaluate(receipt, batch):
    require(isinstance(receipt, dict), "批次回执须为 JSON 对象。")
    records, checks = receipt.get("records"), receipt.get("checks", {})
    require(isinstance(records, list) and isinstance(checks, dict), "回执须提供原始记录和检查结果。")
    groups = {name: {} for name in batch["groups"]}
    for row in records:
        require(isinstance(row, dict) and identifier(row.get("sample")) and identifier(row.get("group")),
                "每条原始记录须写明有效的 sample 和 group。")
        sample, group, data = row["sample"], row["group"], row.get("metrics")
        require(group in groups and sample not in groups[group], "存在未登记的组别或重复样本。")
        require(isinstance(data, dict) and all(identifier(key) and number(value) for key, value in data.items()),
                "指标名须为编号，指标值须为有限数值。")
        groups[group][sample] = data
    require(Counter({key: len(values) for key, values in groups.items()}) == Counter(batch["groups"]),
            "实际组别样本数量与登记数量不一致。")
    if batch["paired"]:
        require(all(samples.keys() == next(iter(groups.values())).keys() for samples in groups.values()),
                "各组的样本未能一一配对。")
    require(all(type(checks.get(check)) is bool for check in batch["checks"]), "回执缺少已登记的布尔验收项。")
    failed = [check for check in batch["checks"] if not checks[check]]
    comparisons = []
    for model in batch["comparisons"]:
        key = model["metric"]
        observed = [list(groups[name].values()) for name in (model["baseline"], model["candidate"])]
        require(all(key in measures for values in observed for measures in values), f"部分样本缺少指标 {key}。")
        aggregate = AGGREGATES[model["aggregate"]]
        baseline, candidate = [aggregate([row[key] for row in values]) for values in observed]
        ratio = candidate / baseline if baseline else None
        delta, rule = candidate - baseline, model["rule"]
        require(all(number(value) for value in (baseline, candidate, delta)) and (ratio is None or number(ratio)),
                f"指标 {key} 的汇总值超出数值范围。")
        passed = None
        if rule:
            value = {"candidate": candidate, "difference": delta, "ratio": ratio}[rule["on"]]
            require(value is not None, f"指标 {key} 的基线为零，无法计算比率。")
            passed = value >= rule["value"] if rule["op"] == "atLeast" else value <= rule["value"]
            if not passed:
                failed.append(key)
        comparisons.append({**model, "baselineValue": baseline, "candidateValue": candidate,
                            "difference": delta, "ratio": ratio, "passed": passed})
    return records, comparisons, failed


def batch_location(request, execution, batch):
    expected = output_dir(request, execution["session"]) / "批次" / batch["id"]
    require(expected.resolve() == expected, "批次目录应位于实验执行目录内。")
    return expected


def local_environment(root, receipt):
    keys = {"SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "LANG", "LC_ALL", "TZ"}
    environment = {key: value for key, value in os.environ.items() if key.upper() in keys}
    environment.update({
        "AUTOLOOP_EXPERIMENT_WORKSPACE": str(root), "AUTOLOOP_EXPERIMENT_RECEIPT": str(receipt),
        "TMP": str(receipt.parent), "TEMP": str(receipt.parent), "TMPDIR": str(receipt.parent),
        "PYTHONIOENCODING": "utf-8",
    })
    return environment


def execute_batch(request, execution, batch):
    folder = batch_location(request, execution, batch)
    folder.mkdir(parents=True, exist_ok=True)
    journal = folder / "结束.json"
    if journal.is_file():
        return read_json(journal)
    receipt = folder / "回执.json"
    start = folder / "开始.json"
    root = workspace(request)
    summary = {"id": batch["id"], "experiment": batch["experiment"], "phase": batch["phase"],
               "status": "anomaly", "reason": "", "log": str(folder), "records": [], "comparisons": []}
    try:
        script = workspace_script(root, batch["script"])
        require(hashlib.sha256(script.read_bytes()).hexdigest() == batch["sha256"],
                "登记的脚本在执行清单冻结后发生变化。")
        launcher = [sys.executable, "-B"] if script.suffix.lower() == ".py" else [request["node"]]
        command = [*launcher, str(script), *batch["args"]]
        with start.open("x", encoding="utf-8") as stream:
            json.dump({"argv": command, "workspace": str(root), "cwd": str(folder), "sha256": batch["sha256"],
                       "startedAt": datetime.now(timezone.utc).isoformat()},
                      stream, ensure_ascii=False)
        with (folder / "stdout.log").open("wb") as stdout, (folder / "stderr.log").open("wb") as stderr:
            run = subprocess.run(command, cwd=folder, env=local_environment(root, receipt), shell=False, stdin=subprocess.DEVNULL,
                                 stdout=stdout, stderr=stderr, timeout=batch["timeoutSeconds"],
                                 **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}))
        require(run.returncode == 0, f"脚本返还退出码 {run.returncode}。")
        require(receipt.resolve() == receipt and receipt.is_file(), "脚本没有写出回执 JSON。")
        records, comparisons, failed = evaluate(read_json(receipt), batch)
        status = "passed" if not failed else "anomaly" if batch["phase"] == "pilot" else "criterion_not_met"
        summary.update(status=status, reason="未达到 " + "、".join(failed) if failed else "",
                       records=records, comparisons=comparisons)
    except FileExistsError:
        return {**summary, "reason": "批次已有启动记录。先核对该批日志和进程状态。"}
    except subprocess.TimeoutExpired:
        summary["reason"] = f"批次超过 {batch['timeoutSeconds']} 秒。"
    except (OSError, ValueError, OverflowError) as error:
        summary["reason"] = str(error)
    summary["finishedAt"] = datetime.now(timezone.utc).isoformat()
    write_json(journal, summary)
    return summary


def run_phase(request, state, phase):
    execution = state["execution"]
    results, anomalies = [], list(state["anomalies"])
    for batch in execution["batches"]:
        if batch["phase"] != phase:
            continue
        if batch["mode"] == "manual":
            row = {"status": "deferred", "reason": batch["reason"]}
        elif phase == "formal" and any(
                result["status"] != "passed" for result in state["pilot_results"]
                if result["experiment"] == batch["experiment"]):
            row = {"status": "deferred", "reason": "同一实验的预实验尚未全部通过。"}
        else:
            row = execute_batch(request, execution, batch)
        summary = {**{key: batch[key] for key in ("id", "experiment", "phase")},
                   **{key: row[key] for key in ("status", "reason", "log") if key in row}}
        results.append(summary)
        if summary["status"] == "anomaly":
            anomalies.append(summary)
    return {f"{phase}_results": results, "anomalies": anomalies, "review_needed": bool(anomalies)}


def pilot(request, state):
    return run_phase(request, state, "pilot")


def formal(request, state):
    return run_phase(request, state, "formal")


def csv_artifact(file, columns, rows):
    buffer = StringIO()
    writer = csv.writer(buffer)
    writer.writerow(columns)
    writer.writerows([
        "'" + value if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r", "\n")) else value
        for value in row
    ] for row in rows)
    atomic_text(file, "\ufeff" + buffer.getvalue())


def table_cell(value):
    return str(value).replace("|", "｜").replace("\r", " ").replace("\n", " ")


def report(request, state):
    execution = state["execution"]
    folder = output_dir(request, request["session"])
    batches = {batch["id"]: batch for batch in execution["batches"]}
    results = state["pilot_results"] + state["formal_results"]
    raw_rows, comparison_rows = [], []
    labels = {"passed": "通过", "anomaly": "执行异常或预实验未通过", "criterion_not_met": "未达到门槛", "deferred": "待执行"}
    lines = ["# 实验执行报告", "", f"方案文件：{Path(execution['plan']).name}",
             f"方案 SHA-256：{execution['sha256']}", "",
             "| 实验 | 阶段 | 批次 | 状态 | 说明 |", "| --- | --- | --- | --- | --- |"]
    for result in results:
        batch = batches[result["id"]]
        lines.append("| " + " | ".join(table_cell(value) for value in (
            batch["experiment"], "预实验" if batch["phase"] == "pilot" else "正式实验", batch["id"],
            labels[result["status"]], result["reason"])) + " |")
        if "log" not in result:
            continue
        journal = batch_location(request, execution, batch) / "结束.json"
        if not journal.is_file():
            continue
        details = read_json(journal)
        for record in details["records"]:
            for metric, value in record["metrics"].items():
                raw_rows.append((batch["experiment"], batch["phase"], batch["id"], record["sample"], record["group"], metric, value))
        for row in details["comparisons"]:
            comparison_rows.append((batch["experiment"], batch["phase"], batch["id"], row["metric"], row["unit"],
                                    row["aggregate"], row["baseline"], row["baselineValue"], row["candidate"],
                                    row["candidateValue"], row["difference"], row["ratio"],
                                    json.dumps(row["rule"], ensure_ascii=False) if row["rule"] else "",
                                    "通过" if row["passed"] is True else "未通过" if row["passed"] is False else ""))
    if not results:
        lines.extend(["", "本轮没有运行批次。"])
    if comparison_rows:
        lines.extend(["", "## 对照结果", "", "| 批次 | 指标 | 基线组 | 实验组 | 差值 | 判定 |",
                      "| --- | --- | --- | --- | --- | --- |"])
        for _, _, batch_id, metric, unit, aggregate, base, base_value, candidate, candidate_value, delta, _, _, conclusion in comparison_rows:
            cells = (batch_id, f"{metric}（{aggregate}）", f"{base} {base_value:g} {unit}".strip(),
                     f"{candidate} {candidate_value:g} {unit}".strip(), f"{delta:g}", conclusion or "已记录")
            lines.append("| " + " | ".join(table_cell(value) for value in cells) + " |")
    if state["anomalies"]:
        lines.extend(["", "## 异常", "", *[
            f"- {item.get('id', item.get('stage'))}：{item['reason']}" for item in state["anomalies"]
        ]])
    if state["review"]:
        lines.extend(["", "## AI 复核", "", state["review"].strip()])
    lines.extend(["", "[原始记录](原始记录.csv) · [对照结果](对照结果.csv) · [复现清单](复现清单.json)"])
    atomic_text(folder / FILES[0], "\n".join(lines) + "\n")
    csv_artifact(folder / FILES[1], ["实验", "阶段", "批次", "样本", "组别", "指标", "值"], raw_rows)
    csv_artifact(folder / FILES[2], ["实验", "阶段", "批次", "指标", "单位", "统计", "基线组", "基线值", "实验组",
                                    "实验值", "实验组减基线", "实验组比基线", "门槛", "判定"], comparison_rows)
    write_json(folder / FILES[3], {**execution, "results": results})
    counts = Counter(row["status"] for row in results)
    if state["anomalies"]:
        output = f"实验执行已记录，发现 {len(state['anomalies'])} 项异常。"
    elif counts["deferred"]:
        output = f"实验执行已记录，{counts['deferred']} 个批次待执行。"
    else:
        output = "实验执行结束，对照结果已保存。"
    return {"report_files": FILES, "output": output}
