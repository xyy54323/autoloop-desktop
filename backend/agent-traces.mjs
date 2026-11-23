import { open, readdir } from "node:fs/promises";
import path from "node:path";

async function readTail(file, maxBytes) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    if (!size) return { text: "", truncated: false };
    const length = Math.min(size, maxBytes + 1);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, size - length));
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    const truncated = size > length;
    if (truncated) {
      const boundary = text.indexOf("\n");
      text = boundary < 0 ? "" : text.slice(boundary + 1);
    }
    return { text, truncated };
  } finally {
    await handle.close();
  }
}

function traceRecord(line, at) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.trace !== "string" || !value.trace) return null;
  if (value.type === "agent_event" && value.event && typeof value.event === "object" && !Array.isArray(value.event)) {
    return { trace: value.trace, agent: value.agent, at: typeof value.at === "string" ? value.at : at,
      type: "event", event: value.event };
  }
  if (value.type === "agent_status" && typeof value.status === "string") {
    return { trace: value.trace, agent: value.agent, at: typeof value.at === "string" ? value.at : at,
      type: "status", status: value.status, message: typeof value.message === "string" ? value.message : "" };
  }
  return null;
}

export async function readAgentTraces(runDirectory, { maxBytes = 1024 * 1024, maxEvents = 300 } = {}) {
  const directory = path.join(runDirectory, "agent-traces");
  const names = (await readdir(directory).catch(() => []))
    .filter(name => name.endsWith(".jsonl"))
    .sort();
  const grouped = new Map();
  for (const name of names) {
    const file = path.join(directory, name);
    const tail = await readTail(file, maxBytes).catch(() => null);
    if (!tail?.text) continue;
    const fileGroups = new Set();
    const lines = tail.text.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const record = traceRecord(line, "");
      if (!record) continue;
      let group = grouped.get(record.trace);
      if (!group) {
        group = { trace: record.trace, agent: "", status: "recorded", startedAt: "", updatedAt: "", truncated: false, records: [] };
        grouped.set(record.trace, group);
      }
      fileGroups.add(group);
      if (typeof record.agent === "string" && record.agent) group.agent = record.agent;
      if (record.type === "status" && record.status) group.status = record.status;
      if (record.at) {
        if (!group.startedAt) group.startedAt = record.at;
        group.updatedAt = record.at;
      }
      const { trace: _trace, agent: _agent, ...entry } = record;
      group.records.push(entry);
    }
    if (tail.truncated) {
      for (const group of fileGroups) group.truncated = true;
    }
  }
  const result = [];
  for (const group of grouped.values()) {
    const overflow = group.records.length > maxEvents;
    result.push({
      ...group,
      truncated: group.truncated || overflow,
      eventCount: group.records.length,
      records: group.records.slice(-maxEvents),
    });
  }
  result.sort((left, right) => (left.startedAt || "").localeCompare(right.startedAt || "") || left.trace.localeCompare(right.trace));
  return Object.fromEntries(result.map(group => [group.trace, group]));
}
