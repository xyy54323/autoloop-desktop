"""Runtime helpers used by the generated, inspectable LangGraph source."""
from __future__ import annotations

import contextlib
import contextvars
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from threading import Lock
import time
from typing import Any
from langgraph.config import get_config
from langgraph.types import interrupt
from langgraph.errors import GraphInterrupt

event_output = Lock()


def merge_dict(previous, update):
    return {**(previous or {}), **(update or {})}


def emit(event):
    line = json.dumps(event, ensure_ascii=False, default=str) + "\n"
    with event_output:
        sys.__stdout__.write(line)
        sys.__stdout__.flush()


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def legacy_cache_key(node_id, agent_id, prompt):
    return hashlib.sha256((node_id + "\0" + agent_id + "\0" + prompt).encode()).hexdigest()


def agent_scope(agent):
    return [agent["id"], agent.get("access", "read"), agent.get("model"), agent.get("launch")]


class WorkflowContext:
    def __init__(self, request, prefix=""):
        self.request = request
        self.workflow = request["workflow"]
        self.fields = {field["name"]: field for field in self.workflow["fields"]}
        self.nodes = {node["id"]: node for node in self.workflow["nodes"]}
        self.current_node = contextvars.ContextVar("workflow_node", default="")
        self.prefix = prefix

    def node_path(self, node_id):
        return f"{self.prefix}/{node_id}" if self.prefix else node_id

    def module_context(self, node_id, comments_field):
        return WorkflowContext(
            {**self.request, "workflow": self.workflow["modules"][node_id], "approvalCommentsField": comments_field},
            self.node_path(node_id),
        )

    def invoke_module(self, node_id, state, graph, child):
        node = self.nodes[node_id]
        initial = {name: deepcopy(field["default"]) for name, field in child.fields.items()}
        initial.update({port: deepcopy(state[parent]) for port, parent in node.get("inputs", {}).items()})
        shares_messages = self.request.get("sharedContext") and (
            child.fields.get("messages", {}).get("type") == "list"
            and child.fields["messages"].get("reducer") == "append"
        )
        original_messages = len(state.get("messages", [])) if shares_messages else 0
        if shares_messages:
            initial["messages"] = deepcopy(state.get("messages", []))
        start_edges = [edge for edge in child.workflow["edges"] if edge["source"] == "__start__"]
        if not any(edge.get("condition") for edge in start_edges):
            for edge in start_edges:
                emit({"type": "edge_taken", "source": child.node_path("__start__"), "target": child.node_path(edge["target"])})
        result = graph.invoke(initial)
        update = {parent: result[port] for port, parent in node.get("outputs", {}).items()}
        if shares_messages and result["messages"][original_messages:]:
            update["messages"] = result["messages"][original_messages:]
        return update

    def render(self, template, state):
        def value(match):
            result = state.get(match.group(1), "")
            return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        return re.sub(r"\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}", value, template)

    def convert(self, field, value):
        kind = self.fields[field]["type"]
        if kind == "string":
            return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                if kind == "list":
                    value = [value]
                else:
                    raise ValueError(f"字段 {field} 需要合法的 {kind} JSON 值")
        return value

    def validate_update(self, update):
        if not isinstance(update, dict):
            raise ValueError("节点必须返回 State 更新对象，如 return {'output': '结果'}")
        for name, value in update.items():
            if name not in self.fields:
                raise ValueError(f"节点写入了未定义的 State 字段：{name}")
            kind = self.fields[name]["type"]
            valid = {"string": isinstance(value, str), "number": isinstance(value, (int, float)) and not isinstance(value, bool), "boolean": isinstance(value, bool), "list": isinstance(value, list), "object": isinstance(value, dict)}[kind]
            if not valid:
                raise ValueError(f"字段 {name} 的值与 {kind} 类型不一致")
        return update

    def checked(self, function, node_id):
        node = self.nodes[node_id]
        trace_id = self.node_path(node_id)
        hide_messages = self.request.get("filterAgentContext") and node["type"] == "agent" and node.get("readSharedContext") is not True
        def wrapped(state):
            if hide_messages:
                state = {name: value for name, value in state.items() if name != "messages"}
            started = time.perf_counter()
            emit({"type": "node_start", "node": trace_id, "input": state})
            token = self.current_node.set(node_id)
            try:
                with contextlib.redirect_stdout(sys.stderr):
                    update = function(state)
                update = self.validate_update(update)
            except GraphInterrupt:
                emit({"type": "node_waiting", "node": trace_id})
                raise
            except Exception as error:
                emit({"type": "node_error", "node": trace_id, "error": str(error), "durationMs": round((time.perf_counter() - started) * 1000)})
                raise
            finally:
                self.current_node.reset(token)
            emit({"type": "node_end", "node": trace_id, "update": update, "durationMs": round((time.perf_counter() - started) * 1000)})
            edges = [edge for edge in self.workflow["edges"] if edge["source"] == node_id]
            if not any(edge.get("condition") for edge in edges):
                for edge in edges:
                    emit({"type": "edge_taken", "source": trace_id, "target": self.node_path(edge["target"])})
            return update
        return wrapped

    def agent_prompt(self, node, template, state, inputs):
        prompt = self.render(template, state)
        selected = {name: state.get(name) for name in inputs if name != "messages" or not self.request.get("filterAgentContext")}
        if node.get("readSharedContext") is True and "messages" in state and not re.search(r"\{\{\s*messages\s*\}\}", template):
            selected["messages"] = state["messages"]
        if selected:
            prompt += "\n\n本节点输入资料（JSON）：\n" + json.dumps(selected, ensure_ascii=False)
        return prompt

    def agent_with_workspace_access(self, node, agent):
        task_access = self.request.get("workspaceAccess")
        node_access = node.get("workspaceAccess")
        if node_access == "read":
            return {**agent, "access": "read"}
        if "edit" in (task_access, node_access):
            return {**agent, "access": "edit"}
        if "full" in (task_access, node_access):
            return {**agent, "access": "full"}
        return agent

    def previous_codex_session(self, node_id, agent, cwd):
        previous = self.request.get("previousRunDirectory")
        if not previous or agent["id"] != "codex":
            return None
        directory = Path(previous)
        try:
            run = json.loads((directory / "run.json").read_text(encoding="utf-8"))
            if (run["status"] != "done" or run.get("testId") or "context_key=" in run["source"]
                    or (run.get("taskContext") or run["id"]) != self.request["contextScope"]
                    or run["workflow"]["id"] != self.workflow["id"]
                    or os.path.normcase(os.path.realpath(run["cwd"])) != cwd):
                return None
            old = WorkflowContext(run)
            node = old.nodes[node_id]
            record = run["nodes"][node_id]
            if node["type"] != "agent" or node.get("agentId") != "codex" or node.get("tools") or record["status"] != "completed":
                return None
            old_agents = (old.agent_with_workspace_access(node, item) for item in run["agents"] if item["id"] == "codex")
            if not any(agent_scope(item) == agent_scope(agent) for item in old_agents):
                return None
            prompt = old.agent_prompt(node, node["prompt"], record["input"], node.get("inputFields", []))
            signature = legacy_cache_key(node_id, "codex", prompt)
            cached = json.loads((directory / "agent-cache" / f"{signature}.json").read_text(encoding="utf-8"))
            session = cached.get("session")
            if cached.get("completed") is True and re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", session or ""):
                return session
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def agent(self, agent_id, template, output_field, state, inputs, context_key=None, cwd=None, timeout=None,
              run_session=None):
        agent = next((item for item in self.request["agents"] if item["id"] == agent_id and item.get("enabled")), None)
        if not agent:
            raise ValueError(f"Agent {agent_id} 未接入")
        node_id = self.current_node.get()
        node = self.nodes[node_id]
        trace_id = self.node_path(node_id)
        agent = self.agent_with_workspace_access(node, agent)
        if timeout is not None:
            agent = {**agent, "timeout": timeout}
        prompt = self.agent_prompt(node, template, state, inputs)
        cwd = cwd or self.request["cwd"]
        directory = Path(self.request["runDirectory"])
        if run_session:
            signature = digest([trace_id, agent_scope(agent), run_session, prompt])
        elif context_key is None:
            # Saved graphs generated before the node setting still use their original retry cache.
            signature = legacy_cache_key(trace_id, agent_id, prompt)
        else:
            step = get_config()["metadata"]["langgraph_step"]
            signature = digest([step, trace_id, agent_id, prompt])
        trace_file = directory / "agent-traces" / f"{hashlib.sha256(trace_id.encode()).hexdigest()}.jsonl"
        job = {"agent": agent, "core": self.request["core"], "cwd": cwd, "prompt": prompt,
               "cacheFile": str(directory / "agent-cache" / f"{signature}.json"), "traceId": trace_id,
               "traceFile": str(trace_file)}
        if run_session:
            real_cwd = os.path.normcase(os.path.realpath(cwd))
            session_key = digest([self.workflow["id"], self.prefix, run_session, real_cwd, agent_scope(agent)])
            # Manual retries copy agent-cache into the new attempt.
            job["sessionStore"] = {"file": str(directory / "agent-cache" / "run-sessions.sqlite"),
                                   "key": session_key, "runLocal": True}
        elif context_key:
            scope = self.request.get("contextScope")
            session_directory = Path(self.request["contextDirectory"]) if scope else directory / "agent-sessions"
            real_cwd = os.path.normcase(os.path.realpath(cwd))
            session_key = digest([scope, self.workflow["id"], trace_id, context_key, real_cwd, agent_scope(agent)])
            job["sessionStore"] = {"file": str(session_directory / "sessions.sqlite"), "key": session_key,
                                   "previousSession": self.previous_codex_session(node_id, agent, real_cwd)}
        environment = dict(os.environ)
        environment.pop("ELECTRON_RUN_AS_NODE", None)
        kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
        tools = node.get("tools")
        entry = "agent-call.mjs"
        if tools:
            job.update({"tools": tools, "nodeId": trace_id, "runId": directory.name, "home": str(directory.parents[2])})
            job["cacheFile"] += f".step-{get_config()['metadata']['langgraph_step']}"
            entry = "workflow-agent.mjs"
        result = subprocess.run([self.request["node"], str(Path(__file__).with_name(entry))], input=json.dumps(job, ensure_ascii=False), encoding="utf-8", capture_output=True, cwd=cwd, env=environment, **kwargs)
        if result.returncode:
            raise RuntimeError(result.stderr.strip()[-3000:] or "Agent 调用失败")
        response = json.loads(result.stdout)
        # Keep protocol events on the original stream even while node prints are redirected.
        emit({"type": "usage", "node": trace_id, "usage": response.get("usage", {})})
        update = {output_field: self.convert(output_field, response["text"])}
        if "messages" in self.fields and self.fields["messages"].get("reducer") == "append" and output_field != "messages":
            message = {"agent": agent_id, "output": response["text"]}
            if self.request.get("sharedContext"):
                message.update({"role": "assistant", "node": trace_id})
            update["messages"] = [message]
        return update

    def approval(self, node_id, question, options, output_field, state):
        decision = interrupt({"node": self.node_path(node_id), "title": self.render(question, state)[:200], "text": str(state.get("output", "")) or "请选择此步骤的处理方式。", "textComplete": True, "options": options})
        comment = decision.get("text") if isinstance(decision, dict) else None
        if self.fields[output_field]["type"] == "boolean":
            decision = decision.get("choice") == 0 if isinstance(decision, dict) else bool(decision)
        elif isinstance(decision, dict):
            decision = decision.get("chosen", decision.get("text", ""))
        update = {output_field: self.convert(output_field, decision)}
        comment_field = self.request.get("approvalCommentsField")
        if comment_field:
            update[comment_field] = {node_id: comment if isinstance(comment, str) else ""}
        return update

    def route(self, node_id, state):
        edges = [edge for edge in self.workflow["edges"] if edge["source"] == node_id]
        fallback = None
        for edge in edges:
            condition = edge.get("condition")
            if not condition:
                fallback = edge["target"]
                continue
            actual, expected, op = state.get(condition["field"]), condition.get("value"), condition["op"]
            try:
                matches = {"eq": lambda: actual == expected, "ne": lambda: actual != expected, "contains": lambda: expected in actual, "gt": lambda: actual > expected, "lt": lambda: actual < expected, "truthy": lambda: bool(actual)}[op]()
            except (TypeError, KeyError):
                matches = False
            if matches:
                emit({"type": "edge_taken", "source": self.node_path(node_id), "target": self.node_path(edge["target"])})
                return edge["target"]
        if fallback is None:
            raise ValueError(f"节点 {node_id} 没有匹配条件，也没有“否则”连线")
        emit({"type": "edge_taken", "source": self.node_path(node_id), "target": self.node_path(fallback)})
        return fallback
