"""One checkpointed LangGraph invocation; no process remains while waiting for a person."""
import json
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import traceback
from uuid import uuid4
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command
from workflow_runtime import WorkflowContext, emit
from workflow_history import append_history, seed_history


def import_checkpoint(database, retry, build_graph, context, config):
    if not retry or database.is_file():
        return
    temporary = database.with_name(f"retry-{uuid4().hex}.sqlite")
    source = Path(retry["file"]).resolve().as_uri() + "?mode=ro"
    try:
        with closing(sqlite3.connect(source, timeout=5, uri=True)) as original:
            with closing(sqlite3.connect(temporary, check_same_thread=False)) as copy:
                original.backup(copy)
                if retry.get("trimLatest"):
                    copy.execute("DELETE FROM writes WHERE thread_id=? AND checkpoint_id>=?", (retry["thread"], retry["id"]))
                    copy.execute("DELETE FROM checkpoints WHERE thread_id=? AND checkpoint_id>?", (retry["thread"], retry["id"]))
                    copy.commit()
                saver = SqliteSaver(copy)
                graph = build_graph(context, saver)
                saved = graph.get_state(config)
                if saved.config["configurable"].get("checkpoint_id") != retry["id"] or not set(retry["nodes"]).issubset(saved.next):
                    raise ValueError("检查点已变化，无法继续运行。")
                if retry.get("trimLatest"):
                    checkpoint = saver.get_tuple(config).checkpoint
                    expected = {key.removeprefix("branch:to:") for key in checkpoint["channel_values"] if key.startswith("branch:to:")}
                    if not saved.next or not expected.issubset(saved.next):
                        raise ValueError("当前版本没有检查点指定的后续节点，无法继续运行。")
                    emit({"type": "checkpoint", "id": retry["id"], "createdAt": saved.created_at,
                          "state": saved.values, "next": saved.next, "restoredNodes": list(checkpoint.get("versions_seen", {}))})
        temporary.replace(database)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    directory = Path(request["runDirectory"])
    context = WorkflowContext(request)
    namespace = {}
    exec(compile(request["source"], "workflow.py", "exec"), namespace)
    shared_context = request.get("sharedContext")
    history_file = shared_context.get("file") if shared_context else None
    history_scope = (shared_context or {}).get("scope") or request["workflow"]["id"]
    run_id = request["session"]
    database = directory / "checkpoints.sqlite"
    config = {"configurable": {"thread_id": request.get("checkpointThread") or run_id}, "recursion_limit": request["workflow"].get("recursionLimit", 50)}
    import_checkpoint(database, request.get("retryCheckpoint"), namespace["build_graph"], context, config)
    with sqlite3.connect(database, check_same_thread=False) as connection:
        saver = SqliteSaver(connection)
        graph = namespace["build_graph"](context, saver)
        existing = graph.get_state(config)
        if request.get("retryCheckpoint") and not existing.config.get("configurable", {}).get("checkpoint_id"):
            raise ValueError("没有可恢复的检查点。")
        history = seed_history(connection, history_file, history_scope, run_id) if history_file else []
        pending_ids = {item.id for task in existing.tasks for item in task.interrupts}
        if request.get("resume") is not None and request.get("resumeId") in pending_ids:
            value = Command(resume={request["resumeId"]: request["resume"]})
        elif existing.values or existing.config.get("configurable", {}).get("checkpoint_id"):
            value = None
        else:
            value = {field["name"]: field.get("default") for field in request["workflow"]["fields"]}
            value.update(request.get("initialState", {}))
            context.validate_update(value)
            if shared_context:
                value["messages"] = (history or shared_context.get("seed", [])) + value["messages"]
                user_message = shared_context.get("userMessage")
                if isinstance(user_message, str) and user_message.strip():
                    value["messages"].append({"role": "user", "content": user_message})
        if value is not None and not isinstance(value, Command):
            for edge in request["workflow"]["edges"]:
                if edge["source"] == "__start__":
                    emit({"type": "edge_taken", "source": "__start__", "target": edge["target"]})
        for mode, update in graph.stream(value, config, stream_mode=["values", "checkpoints"]):
            if mode == "values":
                emit({"type": "state_update", "state": update})
            elif mode == "checkpoints":
                emit({"type": "checkpoint", "id": update["config"]["configurable"]["checkpoint_id"], "createdAt": update.get("created_at"), "step": update.get("metadata", {}).get("step"), "state": update.get("values", {}), "next": update.get("next", [])})
        snapshot = graph.get_state(config)
        pending = [item for task in snapshot.tasks for item in task.interrupts]
        if pending:
            emit({"type": "graph_waiting", "state": snapshot.values, "interrupt": {"id": pending[0].id, **pending[0].value}})
        else:
            if history_file:
                append_history(history_file, history_scope, run_id, snapshot.values.get("messages", [])[len(history):])
            emit({"type": "graph_done", "state": snapshot.values})


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit({"type": "graph_error", "error": str(error)})
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
