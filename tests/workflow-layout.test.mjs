import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutWorkflow } from "../shared/workflow-layout.mjs";
import { routeWorkflowEdges } from "../shared/workflow-edge.mjs";

const start = "__start__", end = "__end__";
const edge = (source, target, options) => ({ source, target, ...options });
const graph = (ids, edges) => ({ nodes: ids.map(id => ({ id })), edges });
const size = id => id === start || id === end ? { width: 90, height: 54 } : { width: 190, height: 86 };
function route(workflow) {
  const nodes = [...layoutWorkflow(workflow)].map(([id, point]) => ({ id, ...point, ...size(id) }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const edges = workflow.edges.map(({ source, target, feedback }) => ({ source: byId.get(source), target: byId.get(target), feedback }));
  return { nodes, byId, edges, routes: routeWorkflowEdges(nodes, edges) };
}

function assertClear(route, nodes, { source, target }) {
  const pairs = [...route.d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)]);
  const segments = route.d.includes(" C") ? [[pairs[0], pairs.at(-1)]] : pairs.slice(1).map((point, index) => [pairs[index], point]);
  for (const node of nodes.filter(item => item !== source && item !== target)) {
    for (const [[x1, y1], [x2, y2]] of segments) {
      assert(!(Math.max(x1, x2) > node.x && Math.min(x1, x2) < node.x + node.width &&
        Math.max(y1, y2) > node.y && Math.min(y1, y2) < node.y + node.height),
      `${source.id} → ${target.id} must clear ${node.id}`);
    }
  }
}

test("development workflow centers the default path, separates both approvals and routes feedback outside", () => {
  const workflow = graph(["process", "review_check", "review", "finish", "approve_plan"], [
    edge(start, "process"), edge("process", "review_check"), edge("finish", end),
    edge("review_check", "approve_plan", { condition: {} }),
    edge("review_check", "review", { condition: {} }),
    edge("review_check", "finish"), edge("review", "process", { feedback: true }),
    edge("review", "finish"), edge("approve_plan", "process", { feedback: true }),
  ]);
  const { byId, nodes, edges, routes } = route(workflow);
  const main = [start, "process", "review_check", "finish", end].map(id => byId.get(id));
  assert.equal(new Set(main.map(node => node.y + node.height / 2)).size, 1);
  assert(byId.get("approve_plan").y < byId.get("review_check").y);
  assert(byId.get("review").y > byId.get("review_check").y);
  assert(byId.get("finish").x > byId.get("review").x);
  assert(routes[6].labelY > byId.get("review").y + byId.get("review").height);
  assert(routes[8].labelY < byId.get("approve_plan").y);
  routes.forEach((value, index) => assertClear(value, nodes, edges[index]));
  assert.deepEqual(layoutWorkflow(workflow), layoutWorkflow(structuredClone(workflow)));
});

test("a forward edge that skips over a node on the main line detours around its rectangle", () => {
  const workflow = graph(["split", "step", "merge"], [
    edge(start, "split"), edge("split", "step"), edge("step", "merge"), edge("merge", end),
    edge("split", "merge", { condition: {} }),
  ]);
  const { nodes, routes, edges } = route(workflow);
  assert.match(routes[4].d, / L/);
  routes.forEach((value, index) => assertClear(value, nodes, edges[index]));
});

test("drafts with unmarked cycles and disconnected nodes still produce finite distinct positions", () => {
  const workflow = graph(["first", "second", "draft"], [
    edge(start, "first"), edge("first", "second"), edge("second", "first"),
    edge("second", "second"), edge("second", end), edge("missing", "draft"),
  ]);
  const positions = layoutWorkflow(workflow);
  assert.equal(new Set([...positions.values()].map(({ x, y }) => `${x},${y}`)).size, 5);
  assert([...positions.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
  assert(positions.get("second").x > positions.get("first").x);
  const { nodes, routes, edges } = route({ ...workflow, edges: workflow.edges.slice(0, -1) });
  assert.notEqual(routes[2].bottom, routes[3].bottom);
  routes.forEach((value, index) => assertClear(value, nodes, edges[index]));
});
