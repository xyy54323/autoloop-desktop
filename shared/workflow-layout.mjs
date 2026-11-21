const start = "__start__";
const end = "__end__";

function orderWorkflow({ nodes, edges }) {
  const ids = [start, ...nodes.map(node => node.id), end];
  const outgoing = new Map(ids.map(id => [id, []]));
  for (const edge of edges) {
    if (!edge.feedback && edge.source !== end && edge.target !== start && outgoing.has(edge.target))
      outgoing.get(edge.source)?.push(edge);
  }
  const visiting = new Set();
  const visited = new Set();
  const sorted = [];
  function visit(id) {
    if (visited.has(id)) return;
    visited.add(id);
    visiting.add(id);
    const forward = outgoing.get(id).filter(edge => {
      if (visiting.has(edge.target)) return false;
      visit(edge.target);
      return true;
    });
    outgoing.set(id, forward);
    visiting.delete(id);
    sorted.push(id);
  }
  ids.forEach(visit);
  return { ids, outgoing, sorted };
}

let engine;

export async function layoutWorkflow(workflow) {
  const { ids, outgoing, sorted } = orderWorkflow(workflow);
  const length = new Map([[end, 0]]);
  const primaryNext = new Map();
  for (const id of sorted) {
    let best = -1;
    for (const edge of outgoing.get(id)) {
      const remaining = length.get(edge.target);
      if (remaining === undefined || remaining < best) continue;
      if (remaining === best && (edge.condition || !primaryNext.get(id)?.condition)) continue;
      best = remaining;
      primaryNext.set(id, edge);
    }
    if (best >= 0) length.set(id, best + 1);
  }
  const primary = new Set();
  for (let edge = primaryNext.get(start); edge; edge = primaryNext.get(edge.target)) primary.add(edge);

  if (!engine) {
    const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
    engine ??= new ELK();
  }
  const result = await engine.layout({
    id: "workflow",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.spacing.nodeNode": "74",
      "elk.layered.spacing.nodeNodeBetweenLayers": "110",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
    },
    children: ids.map(id => ({ id, ...(id === start || id === end ? { width: 90, height: 54 } : { width: 190, height: 86 }) })),
    edges: [...outgoing.values()].flat().map((edge, index) => ({
      id: `layout-${index}`, sources: [edge.source], targets: [edge.target],
      layoutOptions: { "elk.layered.priority.straightness": primary.has(edge) ? "50" : "0" },
    })),
  });
  return new Map(result.children.map(({ id, x, y }) => [id, { x: x + 28, y: y + 35 }]));
}
