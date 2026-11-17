"""One checkpointed LangGraph invocation; no process remains while waiting for a person."""
import json
from pathlib import Path
import sqlite3
import sys
import traceback
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command
from workflow_runtime import WorkflowContext, emit


def main():
    request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    directory = Path(request["runDirectory"])
    context = WorkflowContext(request)
    namespace = {}
    exec(compile(request["source"], "workflow.py", "exec"), namespace)
    with sqlite3.connect(directory / "checkpoints.sqlite", check_same_thread=False) as connection:
        saver = SqliteSaver(connection)
        graph = namespace["build_graph"](context, saver)
        config = {"configurable": {"thread_id": request["session"]}, "recursion_limit": request["workflow"].get("recursionLimit", 50)}
        existing = graph.get_state(config)
        has_interrupt = any(task.interrupts for task in existing.tasks)
        if request.get("resume") is not None and has_interrupt:
            value = Command(resume={request["resumeId"]: request["resume"]})
        elif request.get("recover") or existing.values:
            value = None
        else:
            value = {field["name"]: field.get("default") for field in request["workflow"]["fields"]}
            value.update(request.get("initialState", {}))
            context.validate_update(value)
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
            emit({"type": "graph_done", "state": snapshot.values})


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit({"type": "graph_error", "error": str(error)})
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
