import { routeOrthogonalWorkflow } from "./workflow-orthogonal.mjs";
import { routeWorkflowEdges, workflowEdgeLabel } from "./workflow-edge.mjs";

const start = "__start__";
const end = "__end__";
const viewPadding = 24;

export function workflowBounds(nodes, routes) {
  return {
    left: Math.min(...nodes.map(node => node.x), ...routes.map(route => route.left)) - viewPadding,
    top: Math.min(...nodes.map(node => node.y), ...routes.map(route => route.top)) - viewPadding,
    right: Math.max(...nodes.map(node => node.x + node.width), ...routes.map(route => route.right)) + viewPadding,
    bottom: Math.max(...nodes.map(node => node.y + node.height), ...routes.map(route => route.bottom)) + viewPadding,
  };
}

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

export function workflowFitZoom(graphWidth, graphHeight, width, height) {
  const ratio = Math.min(width / graphWidth, height / graphHeight);
  return Math.max(.5, Math.min(1, Math.floor(ratio * 10) / 10));
}

export async function layoutWorkflow(workflow, viewport) {
  return (await planWorkflowLayout(workflow, viewport)).positions;
}

export async function planWorkflowLayout(workflow, viewport) {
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
  if (!viewport) return { positions: layered, zoom: 1 };
  const spine = defaultPath(workflow, outgoing, sorted, primaryNext);
  return fitWorkflow(workflow, result.children, sorted.reverse(), viewport, spine, outgoing);
}

// An unconditional exit normally continues the main line. A bypass around an
// entire processing loop is different: keep that loop's work on the main path.
function defaultPath(workflow, outgoing, sorted, longest) {
  const forward = new Set([...outgoing.values()].flat());
  const heads = new Set(workflow.edges.filter(e => !forward.has(e) && outgoing.has(e.source) && outgoing.has(e.target)).map(e => e.target));
  const reachableHeads = new Map();
  for (const id of sorted) {
    const reachable = new Set(heads.has(id) ? [id] : []);
    for (const edge of outgoing.get(id))
      for (const head of reachableHeads.get(edge.target)) reachable.add(head);
    reachableHeads.set(id, reachable);
  }
  const path = [start];
  for (let id = start; longest.has(id);) {
    const next = longest.get(id);
    const defaults = outgoing.get(id).filter(e => !e.condition && (e.target === end || longest.has(e.target)));
    const bypass = defaults.length === 1 && [...reachableHeads.get(next.target)].some(head => !reachableHeads.get(defaults[0].target).has(head));
    id = defaults.length === 1 && !bypass ? defaults[0].target : next.target;
    path.push(id);
  }
  return path.at(-1) === end ? path : [];
}

// Attach each off-path component at its upstream decision. Parallel excursions
// get separate lanes while consecutive steps in the same excursion stay together.
function branchGrid(spine, order, outgoing) {
  const columns = new Map(spine.map((id, i) => [id, i]));
  const rows = new Map(spine.map(id => [id, 0]));
  const index = new Map(order.map((id, i) => [id, i]));
  const neighbors = new Map(order.map(id => [id, []]));
  for (const [id, links] of outgoing) for (const { target } of links) {
    if (rows.has(id) || rows.has(target)) continue;
    neighbors.get(id).push(target);
    neighbors.get(target).push(id);
  }
  let lanes = 0;
  function place(first, column) {
    if (rows.has(first)) return;
    lanes++;
    const lane = (lanes % 2 ? -1 : 1) * Math.ceil(lanes / 2);
    const pending = [first], group = [];
    rows.set(first, lane);
    while (pending.length) {
      const id = pending.pop();
      group.push(id);
      for (const next of neighbors.get(id)) {
        if (!rows.has(next)) { rows.set(next, lane); pending.push(next); }
      }
    }
    group.sort((a, b) => index.get(a) - index.get(b));
    for (const id of group) columns.set(id, column++);
  }
  for (const id of spine)
    for (const edge of outgoing.get(id)) place(edge.target, columns.get(id));
  for (const id of order) place(id, 0);
  return { columns, rows };
}

function ranks(values, tolerance) {
  const levels = [];
  for (const value of [...values].sort((a, b) => a - b))
    if (!levels.length || value - levels.at(-1) > tolerance) levels.push(value);
  return values.map(value => levels.findLastIndex(level => level <= value));
}

function fitWorkflow(workflow, children, order, { width, height }, spine, outgoing) {
  const byId = new Map(children.map(node => [node.id, node]));
  const indices = new Map(children.map((node, i) => [node.id, i]));
  const conditional = new Set(workflow.edges.filter(e => e.condition).map(e => e.source));
  const links = workflow.edges.filter(e => byId.has(e.source) && byId.has(e.target)).map(e => ({
    from: indices.get(e.source), to: indices.get(e.target), label: workflowEdgeLabel(e, conditional.has(e.source)),
  }));
  const shapes = [], seen = new Set();
  function grid(cols, rows, preference, spaceFactor = 1) {
    const key = spaceFactor + "/" + cols.join(",") + "/" + rows.join(",");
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
      const extra = Math.max(0, Math.min(24, Math.floor(spare / Math.max(1, gaps.length))));
      let cursor = 24;
      return sizes.map((size, i) => { const middle = cursor + size / 2; cursor += size + (gaps[i] || 0) + extra; return middle; });
    };
    const colGaps = Array(widths.length - 1).fill(54), rowGaps = Array(heights.length - 1).fill(64);
    for (const { from, to, label } of links) {
      if (!label || rows[from] !== rows[to] || Math.abs(cols[from] - cols[to]) !== 1) continue;
      const gap = Math.min(cols[from], cols[to]);
      const textWidth = [...label].reduce((sum, char) => sum + (char.codePointAt(0) > 127 ? 14 : 9), 28);
      colGaps[gap] = Math.max(colGaps[gap], textWidth);
    }
    const xs = tracks(widths, width * spaceFactor, colGaps), ys = tracks(heights, height * spaceFactor, rowGaps);
    const nodes = children.map((node, i) => ({ id: node.id, width: node.width, height: node.height,
      x: xs[cols[i]] - node.width / 2, y: ys[rows[i]] - node.height / 2 }));
    const minWidth = Math.max(...nodes.map(n => n.x + n.width)) + viewPadding;
    const minHeight = Math.max(...nodes.map(n => n.y + n.height)) + viewPadding;
    const minOverflow = Math.max(0, minWidth * .5 - width) + Math.max(0, minHeight * .5 - height);
    shapes.push({ nodes, minOverflow, preference });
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
  if (spine.length) {
    const { columns, rows } = branchGrid(spine, order, outgoing);
    const top = Math.min(...rows.values());
    const cols = children.map(n => columns.get(n.id));
    const lanes = children.map(n => rows.get(n.id) - top);
    for (const spaceFactor of [1, 2]) {
      grid(cols, lanes, 2, spaceFactor);
      grid(lanes, cols, 2, spaceFactor);
    }
  }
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
  const spineIndices = spine.map(id => indices.get(id));
  const spineLinks = spineIndices.slice(1).map((to, i) => links.findIndex(l => l.from === spineIndices[i] && l.to === to));
  const processingLoop = spine.length === children.length && workflow.edges.some(edge =>
    byId.has(edge.source) && byId.has(edge.target) && !outgoing.get(edge.source).includes(edge));
  shapes.sort((a, b) => a.minOverflow - b.minOverflow || a.preference - b.preference);
  let best, score;
  for (const shape of shapes) {
    if (score && shape.minOverflow > score[0]) break;
    const edges = links.map(e => ({ source: shape.nodes[e.from], target: shape.nodes[e.to], autoRoute: true, label: e.label }));
    const routing = routeOrthogonalWorkflow(shape.nodes, edges);
    const rendered = routeWorkflowEdges(shape.nodes, edges, routing);
    const { left, top, right, bottom } = workflowBounds(shape.nodes, rendered);
    const graphWidth = right - left, graphHeight = bottom - top;
    const zoom = workflowFitZoom(graphWidth, graphHeight, width, height);
    const overflow = Math.max(0, graphWidth * zoom - width) + Math.max(0, graphHeight * zoom - height);
    const direct = side => spineLinks.length && spineLinks.every(i => {
      const r = routing.routes.get(edges[i]);
      return r?.sourceSide === side && r.segments.length === 1;
    });
    const axis = width >= height ? ["right", "bottom"] : ["bottom", "right"];
    const straight = direct(axis[0]) ? 0 : direct(axis[1]) ? 1 : 2;
    const costs = [overflow, edges.length - routing.routes.size, routing.crossings, routing.shared,
      processingLoop ? 0 : straight, -zoom, shape.preference === 0 ? 0 : 1, straight, routing.cost, shape.preference];
    const diff = score && costs.findIndex((n, i) => n !== score[i]);
    if (!score || diff >= 0 && costs[diff] < score[diff]) {
      best = { zoom, positions: new Map(shape.nodes.map(({ id, x, y }) => [id, { x: x - left, y: y - top }])) };
      score = costs;
    }
  }
  return best;
}
