"""Persist the shared conversation in completed workflow runs."""
import json
import sqlite3
from contextlib import contextmanager


HISTORY_LIMIT = 50


@contextmanager
def history_db(file):
    connection = sqlite3.connect(file, timeout=15)
    try:
        with connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS turns (
                id INTEGER PRIMARY KEY,
                workflow TEXT NOT NULL,
                run TEXT NOT NULL,
                messages TEXT NOT NULL,
                UNIQUE(workflow, run)
            )""")
            connection.execute("CREATE INDEX IF NOT EXISTS turns_workflow ON turns(workflow, id)")
            yield connection
    finally:
        connection.close()


def seed_history(checkpoint, file, workflow_id, run_id):
    # Freeze the initial history for this run before creating its first graph checkpoint.
    with checkpoint:
        checkpoint.execute("CREATE TABLE IF NOT EXISTS autoloop_context_seed (id INTEGER PRIMARY KEY, messages TEXT NOT NULL)")
        saved = checkpoint.execute("SELECT messages FROM autoloop_context_seed WHERE id = 1").fetchone()
        if saved:
            return json.loads(saved[0])
        with history_db(file) as history:
            recent = history.execute(
                "SELECT messages FROM turns WHERE workflow = ? AND run != ? ORDER BY id DESC LIMIT ?",
                (workflow_id, run_id, HISTORY_LIMIT),
            ).fetchall()
        seed = [message for (batch,) in reversed(recent) for message in json.loads(batch)][-HISTORY_LIMIT:]
        checkpoint.execute("INSERT OR IGNORE INTO autoloop_context_seed VALUES (1, ?)", (json.dumps(seed, ensure_ascii=False),))
        return json.loads(checkpoint.execute("SELECT messages FROM autoloop_context_seed WHERE id = 1").fetchone()[0])


def append_history(file, workflow_id, run_id, messages):
    if messages:
        with history_db(file) as connection:
            connection.execute(
                "INSERT INTO turns (workflow, run, messages) VALUES (?, ?, ?) ON CONFLICT(workflow, run) DO NOTHING",
                (workflow_id, run_id, json.dumps(messages, ensure_ascii=False)),
            )
