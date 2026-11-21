import { routeOrthogonalWorkflow } from "./workflow-orthogonal.mjs";
import { routeWorkflowEdges, workflowEdgeLabel } from "./workflow-edge.mjs";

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

export async function layoutWorkflow(workflow, viewport) {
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
  const layered = new Map(result.children.map(({ id, x, y }) => [id, { x: x + 28, y: y + 35 }]));
  if (!viewport) return layered;
  return fitWorkflow(workflow, result.children, sorted.reverse(), viewport);
}

function ranks(values, tolerance) {
  const levels = [];
  for (const value of [...values].sort((a, b) => a - b))
    if (!levels.length || value - levels.at(-1) > tolerance) levels.push(value);
  return values.map(value => levels.findLastIndex(level => level <= value));
}

function fitWorkflow(workflow, children, order, { width, height }) {
  const byId = new Map(children.map(node => [node.id, node]));
  const indices = new Map(children.map((node, i) => [node.id, i]));
  const conditional = new Set(workflow.edges.filter(e => e.condition).map(e => e.source));
  const links = workflow.edges.filter(e => byId.has(e.source) && byId.has(e.target)).map(e => ({
    from: indices.get(e.source), to: indices.get(e.target), label: workflowEdgeLabel(e, conditional.has(e.source)),
  }));
  const shapes = [], seen = new Set();
  function grid(cols, rows, preference) {
    const key = cols.join(",") + "/" + rows.join(",");
    if (seen.has(key)) return;
    seen.add(key);
    const widths = [], heights = [];
    const used = new Set();
    for (let i = 0; i < children.length; i++) {
      const slot = cols[i] + ":" + rows[i];
      if (used.has(slot)) return;
      used.add(slot);
      widths[cols[i]] = Math.max(widths[cols[i]] || 0, children[i].width);
      heights[rows[i]] = Math.max(heights[rows[i]] || 0, children[i].height);
    }
    const tracks = (sizes, space, gaps) => {
      const total = sizes.reduce((a, b) => a + b, 0);
      const spare = space - 48 - total - gaps.reduce((a, b) => a + b, 0);
      const extra = Math.min(30, Math.floor(spare / Math.max(1, gaps.length)));
      let cursor = 24;
      return sizes.map((size, i) => { const middle = cursor + size / 2; cursor += size + Math.max(18, (gaps[i] || 0) + extra); return middle; });
    };
    const colGaps = Array(widths.length - 1).fill(30), rowGaps = Array(heights.length - 1).fill(30);
    for (const { from, to, label } of links) {
      if (!label || rows[from] !== rows[to] || Math.abs(cols[from] - cols[to]) !== 1) continue;
      const gap = Math.min(cols[from], cols[to]);
      const textWidth = [...label].reduce((sum, char) => sum + (char.codePointAt(0) > 127 ? 14 : 9), 20);
      colGaps[gap] = Math.max(colGaps[gap], textWidth);
    }
    const xs = tracks(widths, width, colGaps), ys = tracks(heights, height, rowGaps);
    const nodes = children.map((node, i) => ({ id: node.id, width: node.width, height: node.height,
      x: xs[cols[i]] - node.width / 2, y: ys[rows[i]] - node.height / 2 }));
    const overflow = Math.max(0, ...nodes.map(n => n.x + n.width + 18 - width)) +
      Math.max(0, ...nodes.map(n => n.y + n.height + 18 - height));
    shapes.push({ nodes, overflow, preference });
  }
  function fromCoordinates(points, preference) {
    if (points.some(p => !Number.isFinite(p?.x) || !Number.isFinite(p?.y))) return;
    const cols = ranks(points.map((p, i) => p.x + children[i].width / 2), 65);
    const rows = ranks(points.map((p, i) => p.y + children[i].height / 2), 40);
    grid(cols, rows, preference);
    grid(rows, cols, preference + 1);
  }
  const existing = new Map(workflow.nodes.map(n => [n.id, n]));
  existing.set(start, workflow.positions?.start);
  existing.set(end, workflow.positions?.end);
  fromCoordinates(children.map(n => existing.get(n.id)), 0);
  fromCoordinates(children, 2);
  // Fold the topological order back at each row end, retaining short links between rows.
  const index = new Map(order.map((id, i) => [id, i]));
  const steps = children.map(node => index.get(node.id));
  for (const vertical of [false, true]) {
    const limit = Math.max(2, Math.ceil((vertical ? height / 114 : width / 210)) + 1);
    for (let span = 2; span <= Math.min(limit, children.length); span++) {
      const rows = steps.map(i => Math.floor(i / span));
      const cols = steps.map((i, j) => rows[j] % 2 ? span - 1 - i % span : i % span);
      if (vertical) grid(rows, cols, 3); else grid(cols, rows, 3);
    }
  }
  shapes.sort((a, b) => a.overflow - b.overflow || a.preference - b.preference);
  let best, score;
  for (const shape of shapes.filter(s => s.overflow === shapes[0].overflow)) {
    const edges = links.map(e => ({ source: shape.nodes[e.from], target: shape.nodes[e.to], autoRoute: true, label: e.label }));
    const routing = routeOrthogonalWorkflow(shape.nodes, edges);
    const rendered = routeWorkflowEdges(shape.nodes, edges, routing);
    const left = Math.min(0, ...rendered.map(r => r.left - 12)), top = Math.min(0, ...rendered.map(r => r.top - 12));
    const right = Math.max(...rendered.map(r => r.right), ...shape.nodes.map(n => n.x + n.width));
    const bottom = Math.max(...rendered.map(r => r.bottom), ...shape.nodes.map(n => n.y + n.height));
    const overflow = Math.max(0, right + 8 - left - width) + Math.max(0, bottom + 8 - top - height);
    const costs = [overflow, edges.length - routing.routes.size, routing.crossings, routing.shared,
      shape.preference === 0 ? 0 : 1, routing.cost, shape.preference];
    const diff = score && costs.findIndex((n, i) => n !== score[i]);
    if (!score || diff >= 0 && costs[diff] < score[diff]) {
      best = new Map(shape.nodes.map(({ id, x, y }) => [id, { x: x - left, y: y - top }]));
      score = costs;
    }
  }
  return best;
}
