const start = "__start__";
const end = "__end__";
const columnGap = 300;
const laneGap = 160;

export function layoutWorkflow({ nodes, edges }) {
  const ids = [start, ...nodes.map(node => node.id), end];
  const outgoing = new Map(ids.map(id => [id, []]));
  for (const edge of edges) {
    if (!edge.feedback && edge.source !== end && edge.target !== start && outgoing.has(edge.target))
      outgoing.get(edge.source)?.push(edge);
  }
  const visiting = new Set();
  const order = new Map();
  const sorted = [];
  const incoming = new Map(ids.map(id => [id, []]));
  function visit(id) {
    if (order.has(id)) return;
    order.set(id, order.size);
    visiting.add(id);
    const forward = outgoing.get(id).filter(edge => {
      if (visiting.has(edge.target)) return false;
      visit(edge.target);
      incoming.get(edge.target).push(id);
      return true;
    });
    outgoing.set(id, forward);
    visiting.delete(id);
    sorted.push(id);
  }
  ids.forEach(visit);

  const reachesEnd = new Set([end]);
  for (const id of sorted)
    if (outgoing.get(id).some(edge => reachesEnd.has(edge.target))) reachesEnd.add(id);
  const main = new Set();
  for (let id = start; id;) {
    main.add(id);
    const branches = outgoing.get(id);
    const choices = reachesEnd.has(id) ? branches.filter(edge => reachesEnd.has(edge.target)) : branches;
    id = (choices.find(edge => !edge.condition) ?? choices[0])?.target;
  }
  main.add(end);

  const columns = new Map([[start, 0]]);
  for (const id of sorted.reverse()) {
    const column = columns.get(id) ?? 1;
    columns.set(id, column);
    for (const edge of outgoing.get(id))
      columns.set(edge.target, Math.max(columns.get(edge.target) ?? 0, column + 1));
  }
  columns.set(end, Math.max(0, ...nodes.map(node => columns.get(node.id))) + 1);
  const rows = new Map([...main].map(id => [id, 0]));
  const usedByColumn = new Map();
  for (const id of ids.toSorted((a, b) => columns.get(a) - columns.get(b) || order.get(a) - order.get(b))) {
    if (rows.has(id)) continue;
    const column = columns.get(id);
    const used = usedByColumn.get(column) ?? new Set();
    const branchParent = incoming.get(id).find(parent => rows.get(parent));
    let row = branchParent ? rows.get(branchParent) : -1;
    while (used.has(row)) {
      if (branchParent) row += Math.sign(row);
      else row = row < 0 ? -row : -row - 1;
    }
    used.add(row);
    usedByColumn.set(column, used);
    rows.set(id, row);
  }
  const baseline = 103 - Math.min(...rows.values()) * laneGap;
  return new Map(ids.map(id => [id, {
    x: columns.get(id) ? 215 + (columns.get(id) - 1) * columnGap : 40,
    y: baseline + rows.get(id) * laneGap - (id === start || id === end ? 27 : 43),
  }]));
}
