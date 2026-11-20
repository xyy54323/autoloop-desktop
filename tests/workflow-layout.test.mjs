import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutWorkflow } from "../shared/workflow-layout.mjs";
import { routeWorkflowEdges } from "../shared/workflow-edge.mjs";
import { beginLineAdjustment, lineHit, moveWorkflowLine } from "../shared/workflow-edge-edit.mjs";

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

test("paper processing labels clear adjacent branches and retain independently moved positions", () => {
  const split = { id: "batch", x: 320, y: 230, ...size("batch") };
  const translate = { id: "translate", x: 625, y: 70, ...size("translate") };
  const finish = { id: "summarize", x: 625, y: 230, ...size("summarize") };
  const nodes = [split, translate, finish];
  const edges = [
    edge(split, translate, { label: "还有论文" }),
    edge(split, finish, { label: "处理完毕" }),
    edge(translate, split, { label: "取下一批", feedback: true }),
  ];
  const routes = routeWorkflowEdges(nodes, edges);
  assert(routes[0].labelY < routes[1].labelY - 25, "the branch label stays with the upper branch");
  const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  for (const [index, route] of routes.entries()) {
    const label = route.labelBounds;
    for (const other of routes.slice(0, index)) assert(!intersects(label, other.labelBounds));
    for (const { x, y, width, height } of nodes) {
      assert(!intersects(label, { left: x, right: x + width, top: y, bottom: y + height }));
    }
    for (const { points } of routes) {
      points.slice(1).forEach((point, step) => {
        const from = points[step];
        assert(!intersects(label, { left: Math.min(from.x, point.x), right: Math.max(from.x, point.x),
          top: Math.min(from.y, point.y), bottom: Math.max(from.y, point.y) }));
      });
    }
  }

  edges[1].labelOffset = { x: 36, y: 44 };
  const labelMoved = routeWorkflowEdges(nodes, edges)[1];
  assert.equal(labelMoved.d, routes[1].d);
  assert.equal(labelMoved.labelX - labelMoved.labelAnchor.x, 36);
  assert.equal(labelMoved.labelY - labelMoved.labelAnchor.y, 44);
  edges[1].bendOffset = { x: 12, y: 25 };
  const lineMoved = routeWorkflowEdges(nodes, edges)[1];
  assert.notEqual(lineMoved.d, routes[1].d);
  assert.equal((lineMoved.d.match(/ C/g) || []).length, 2);
  assert.doesNotMatch(lineMoved.d, / L/);
  assert(lineMoved.points.some(point => point.x === lineMoved.bend.x && point.y === lineMoved.bend.y));
  assert.deepEqual(lineMoved.points[0], routes[1].points[0]);
  assert.deepEqual(lineMoved.points.at(-1), routes[1].points.at(-1));
  assert.equal(lineMoved.labelY - lineMoved.labelAnchor.y, 44);

  edges[2].bendOffset = { x: -60, y: -110 };
  const loop = routeWorkflowEdges(nodes, edges)[2];
  assert.match(loop.d, / C/);
  assert.doesNotMatch(loop.d, / L/);
  assert(loop.points.some(point => point.x === loop.bend.x && point.y === loop.bend.y));
  assert.deepEqual(loop.points[0], routes[2].points[0]);
  assert.deepEqual(loop.points.at(-1), routes[2].points.at(-1));
  assert(loop.points[1].x > loop.points[0].x);
  assert(loop.points.at(-2).x < loop.points.at(-1).x);
});

test("dragging the selected arrow smooths every turn and holds its two ports", () => {
  const source = { id: "translate", x: 815, y: 60, ...size("translate") };
  const target = { id: "batch", x: 510, y: 220, ...size("batch") };
  const links = [edge(source, target, { label: "取下一批", feedback: true })];
  const [original] = routeWorkflowEdges([source, target], links);
  const from = original.points[2], to = original.points[3];
  const grab = { x: from.x + (to.x - from.x) * .27, y: from.y };
  const hit = lineHit(original, grab);
  assert.equal(hit.index, 2);
  const pointer = { x: grab.x + 18, y: grab.y - 32 };
  links[0].manualCurve = moveWorkflowLine(beginLineAdjustment(original, hit), pointer);
  const [edited] = routeWorkflowEdges([source, target], links);
  const close = (actual, expected) => Math.hypot(actual.x - expected.x, actual.y - expected.y) < 1e-6;
  assert(edited.points.some(point => close(point, pointer)));
  assert.deepEqual(edited.points[0], original.points[0]);
  assert.deepEqual(edited.points.at(-1), original.points.at(-1));
  assert.deepEqual(edited.labelAnchor, original.labelAnchor);
  assert(!close(edited.segments[0][2], original.segments[0][2]));
  assert(!close(edited.segments.at(-2)[2], original.segments.at(-2)[2]));
  for (const [index, [, approach, corner]] of edited.segments.slice(0, -1).entries()) {
    const [departure] = edited.segments[index + 1];
    const ax = corner.x - approach.x, ay = corner.y - approach.y;
    const bx = departure.x - corner.x, by = departure.y - corner.y;
    const scale = Math.hypot(ax, ay) * Math.hypot(bx, by);
    assert(ax * bx + ay * by > 0);
    assert(Math.abs(ax * by - ay * bx) < scale * 1e-5);
  }
  assert.equal(edited.segments[0][0].y, edited.points[0].y);
  assert.equal(edited.segments.at(-1)[1].y, edited.points.at(-1).y);
});

test("two arrows can overlap while the selected arrow moves beyond that shared stretch", () => {
  const split = { id: "batch", x: 320, y: 230, ...size("batch") };
  const translate = { id: "translate", x: 625, y: 70, ...size("translate") };
  const finish = { id: "summarize", x: 625, y: 230, ...size("summarize") };
  const nodes = [split, translate, finish], links = [edge(split, translate), edge(split, finish)];
  const [branch, main] = routeWorkflowEdges(nodes, links);
  const grab = { x: 530, y: 273 };
  assert(lineHit(branch, grab).distance < 1e-5 && lineHit(main, grab).distance < 1e-5);
  links[1].manualCurve = moveWorkflowLine(beginLineAdjustment(main, lineHit(main, grab)), { x: 530, y: 326 });
  const [untouched, moved] = routeWorkflowEdges(nodes, links);
  assert.equal(untouched.d, branch.d);
  assert.deepEqual(moved.points[0], main.points[0]);
  assert.deepEqual(moved.points.at(-1), main.points.at(-1));
  assert(moved.points.some(point => point.x > 592 && point.x < 611 && point.y > 281));

  links[1].manualCurve.sectionEnds = [1, 2];
  const [, reopened] = routeWorkflowEdges(nodes, links);
  const secondGrab = reopened.points[5];
  assert.equal(reopened.d, moved.d);
  const adjustment = beginLineAdjustment(reopened, lineHit(reopened, secondGrab));
  assert.deepEqual(adjustment.from, main.points[0]);
  assert.deepEqual(adjustment.to, main.points.at(-1));
});
