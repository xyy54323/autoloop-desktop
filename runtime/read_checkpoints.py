"""Read checkpoint snapshots without loading workflow code or creating database files."""
import json
from pathlib import Path
import sqlite3
import sys
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer


def main():
    directory = Path(sys.argv[1])
    run = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    thread = run.get("checkpointThread") or run["id"]
    database = directory / "checkpoints.sqlite"
    if not database.is_file():
        print(json.dumps({"checkpoints": [], "hasMore": False}))
        return
    fields = {field["name"] for field in run.get("workflow", {}).get("fields", [])}
    before = sys.argv[2] if len(sys.argv) > 2 else ""
    serde = JsonPlusSerializer()
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=1) as connection:
        connection.execute("PRAGMA query_only = ON")
        if not connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkpoints'").fetchone():
            print(json.dumps({"checkpoints": [], "hasMore": False}))
            return
        rows = connection.execute("SELECT checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata FROM checkpoints WHERE thread_id=? AND checkpoint_ns=''" + (" AND checkpoint_id < ?" if before else "") + " ORDER BY checkpoint_id DESC LIMIT 31", [thread, *([before] if before else [])]).fetchall()
        result = []
        for identifier, parent, kind, blob, metadata in rows[:30]:
            checkpoint = serde.loads_typed((kind, blob))
            values = checkpoint.get("channel_values", {})
            state = {key: value for key, value in values.items() if key in fields}
            previous = {}
            if parent:
                row = connection.execute("SELECT type,checkpoint FROM checkpoints WHERE thread_id=? AND checkpoint_ns='' AND checkpoint_id=?", (thread, parent)).fetchone()
                if row:
                    previous = serde.loads_typed((row[0], row[1])).get("channel_values", {})
            changed = [key for key in fields if (key in state) != (key in previous) or state.get(key) != previous.get(key)]
            nodes = [key[len("branch:to:"):] for key in previous if key.startswith("branch:to:")]
            result.append({"id": identifier, "parentId": parent, "createdAt": checkpoint.get("ts"), "step": json.loads(metadata or "{}").get("step"), "nodes": nodes, "state": state, "next": [key[len("branch:to:"):] for key in values if key.startswith("branch:to:")], "changed": sorted(changed)})
        print(json.dumps({"checkpoints": result, "hasMore": len(rows) > 30, "nextBefore": result[-1]["id"] if len(rows) > 30 else None}, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
