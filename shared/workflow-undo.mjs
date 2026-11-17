export class WorkflowUndo {
  constructor(limit = 100) { this.limit = limit; this.items = new Map(); }
  bind(value) {
    if (!value) return;
    const encoded = JSON.stringify(value), item = this.items.get(value.id);
    if (!item || item.encoded !== encoded) this.items.set(value.id, { current: structuredClone(value), encoded, previous: [], group: null, at: 0 });
    else item.group = null;
  }
  record(value, { group = null, at = Date.now() } = {}) {
    const item = this.items.get(value.id);
    if (!item) { this.bind(value); return; }
    const encoded = JSON.stringify(value);
    if (encoded === item.encoded) return;
    const previous = item.previous.at(-1);
    if (previous && JSON.stringify(previous) === encoded) item.previous.pop();
    else if (!(group && item.group === group && at - item.at < 800)) {
      item.previous.push(item.current);
      if (item.previous.length > this.limit) item.previous.shift();
    }
    item.current = structuredClone(value); item.encoded = encoded; item.group = group; item.at = at;
  }
  breakGroup(id) { const item = this.items.get(id); if (item) item.group = null; }
  undo(id) {
    const item = this.items.get(id);
    if (!item?.previous.length) return null;
    item.current = item.previous.pop(); item.encoded = JSON.stringify(item.current); item.group = null;
    return structuredClone(item.current);
  }
  rename(id, name) {
    const item = this.items.get(id); if (!item) return;
    for (const snapshot of [item.current, ...item.previous]) snapshot.name = name;
    item.encoded = JSON.stringify(item.current); item.group = null;
  }
  remove(id) { this.items.delete(id); }
}
