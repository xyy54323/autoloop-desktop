import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutWorkflow, planWorkflowLayout } from "../shared/workflow-layout.mjs";
import { routeOrthogonalWorkflow } from "../shared/workflow-orthogonal.mjs";
import { resetWorkflowLineShape, routeWorkflowEdges, workflowLineCanBePlaced, workflowPolylineCanBePlaced } from "../shared/workflow-edge.mjs";
import { beginLineAdjustment, lineHit, moveWorkflowLine, moveWorkflowSegment, restoreWorkflowPolyline } from "../shared/workflow-edge-edit.mjs";

const start = "__start__", end = "__end__";
const edge = (source, target, options) => ({ source, target, ...options });
const graph = (ids, edges) => ({ nodes: ids.map(id => ({ id })), edges });
const size = id => id === start || id === end ? { width: 90, height: 54 } : { width: 190, height: 86 };
async function route(workflow) {
  const positions = await layoutWorkflow(workflow);
  const nodes = [...positions].map(([id, point]) => ({ id, ...point, ...size(id) }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const edges = workflow.edges.map(({ source, target, feedback }) => ({ source: byId.get(source), target: byId.get(target), feedback }));
  return { nodes, byId, edges, routes: routeWorkflowEdges(nodes, edges) };
}

function assertClear(route, nodes, { source, target }) {
  const segments = route.points.slice(1).map((point, index) => [route.points[index], point]);
  for (const node of nodes.filter(item => item !== source && item !== target)) {
    for (const [from, to] of segments) {
      for (const t of [0, .25, .5, .75, 1]) {
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        assert(!(x > node.x && x < node.x + node.width && y > node.y && y < node.y + node.height),
          `${source.id} → ${target.id} must clear ${node.id}`);
      }
    }
  }
}

test("development workflow orders the main chain, separates both approvals and routes feedback outside", async () => {
  const workflow = graph(["process", "review_check", "review", "finish", "approve_plan"], [
    edge(start, "process"), edge("process", "review_check"), edge("finish", end),
    edge("review_check", "approve_plan", { condition: {} }),
    edge("review_check", "review", { condition: {} }),
    edge("review_check", "finish"), edge("review", "process", { feedback: true }),
    edge("review", "finish"), edge("approve_plan", "process", { feedback: true }),
  ]);
  const { byId, nodes, edges, routes } = await route(workflow);
  const main = [start, "process", "review_check", "review", "finish", end].map(id => byId.get(id));
  assert(main.every((node, index) => !index || node.x > main[index - 1].x));
  assert.notEqual(byId.get("approve_plan").y, byId.get("review").y);
  const top = Math.min(...nodes.map(node => node.y));
  const bottom = Math.max(...nodes.map(node => node.y + node.height));
  for (const index of [6, 8]) assert(routes[index].top < top || routes[index].bottom > bottom);
  routes.forEach((value, index) => assertClear(value, nodes, edges[index]));
  assert.deepEqual(await layoutWorkflow(workflow), await layoutWorkflow(structuredClone(workflow)));
});

test("approval and review sit on opposite sides of the straight default path, including at 50%", async () => {
  const workflow = graph(["work", "decide", "review", "finish", "approve", "dispatch"], [
    edge(start, "work"), edge("work", "decide"), edge("finish", end),
    edge("decide", "approve", { condition: {}, label: "需要批准方案" }),
    edge("decide", "review", { condition: {}, label: "需要人工审核" }),
    edge("decide", "finish", { label: "无需审核" }),
    edge("approve", "work", { feedback: true, label: "交回 Codex" }), edge("review", "dispatch"),
    edge("dispatch", "work", { condition: {}, feedback: true, label: "交回 Codex" }),
    edge("dispatch", "finish", { label: "完成审核" }),
  ]);
  for (const [width, height, expectedZoom] of [[1014, 549, .9], [600, 350, .5]]) {
    const { positions, zoom } = await planWorkflowLayout(workflow, { width, height });
    assert.equal(zoom, expectedZoom);
    const nodes = [...positions].map(([id, point]) => ({ id, ...point, ...size(id) }));
    const byId = new Map(nodes.map(n => [n.id, n]));
    const edges = workflow.edges.map(e => ({ ...e, source: byId.get(e.source), target: byId.get(e.target), autoRoute: true }));
    const routing = routeOrthogonalWorkflow(nodes, edges);
    assert.equal(routing.routes.size, edges.length);
    assert.equal(routing.crossings, 0);
    assert.equal(routing.shared, 0);
    for (const i of [0, 1, 5, 2]) {
      const route = routing.routes.get(edges[i]);
      assert.equal(route.sourceSide, "right");
      assert.equal(route.segments.length, 1);
    }
    assert(positions.get("approve").y < positions.get("decide").y);
    assert(positions.get("decide").y < positions.get("review").y);
    assert.equal(positions.get("review").y, positions.get("dispatch").y);
    for (const n of nodes)
      assert(n.x >= 0 && n.y >= 0 && (n.x + n.width) * zoom <= width && (n.y + n.height) * zoom <= height);
    routeWorkflowEdges(nodes, edges, routing).forEach((r, i) => {
      assert(r.left >= 0 && r.top >= 0 && r.right * zoom <= width && r.bottom * zoom <= height);
      assertClear(r, nodes, edges[i]);
    });
  }
});

test("a linear workflow stays in a single row when zooming out makes the row fit", async () => {
  const ids = ["a", "b", "c", "d", "e"];
  const chain = [start, ...ids, end];
  const workflow = graph(ids, chain.slice(1).map((id, i) => edge(chain[i], id)));
  const { positions, zoom } = await planWorkflowLayout(workflow, { width: 810, height: 450 });
  assert(zoom >= .5 && zoom < 1);
  const middle = positions.get(start).y + size(start).height / 2;
  chain.forEach((id, i) => {
    assert.equal(positions.get(id).y + size(id).height / 2, middle);
    if (i) assert(positions.get(id).x > positions.get(chain[i - 1]).x);
    assert((positions.get(id).x + size(id).width) * zoom <= 810);
  });
});

test("a forward edge that skips over a node on the main line detours around its rectangle", async () => {
  const workflow = graph(["split", "step", "merge"], [
    edge(start, "split"), edge("split", "step"), edge("step", "merge"), edge("merge", end),
    edge("split", "merge", { condition: {} }),
  ]);
  const { nodes, routes, edges } = await route(workflow);
  assert.match(routes[4].d, / L/);
  routes.forEach((value, index) => assertClear(value, nodes, edges[index]));
});

test("drafts with unmarked cycles and disconnected nodes still produce finite distinct positions", async () => {
  const workflow = graph(["first", "second", "draft"], [
    edge(start, "first"), edge("first", "second"), edge("second", "first"),
    edge("second", "second"), edge("second", end), edge("missing", "draft"),
  ]);
  const positions = await layoutWorkflow(workflow);
  assert.equal(new Set([...positions.values()].map(({ x, y }) => `${x},${y}`)).size, 5);
  assert([...positions.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
  assert(positions.get("second").x > positions.get("first").x);
  const { nodes, routes, edges } = await route({ ...workflow, edges: workflow.edges.slice(0, -1) });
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

test("two arrows can overlap while dragging only the selected arrow", () => {
  const split = { id: "batch", x: 320, y: 230, ...size("batch") };
  const finish = { id: "summarize", x: 625, y: 230, ...size("summarize") };
  const nodes = [split, finish], links = [edge(split, finish, { id: "one" }), edge(split, finish, { id: "two" })];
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

test("an invalid saved curve recovers a short route that can be dragged again", () => {
  const source = { id: "prepare", x: 168, y: 210, ...size("prepare") };
  const choice = { id: "choice", x: 456, y: 210, ...size("choice") };
  const target = { id: "project", x: 457.333, y: 41.714, ...size("project") };
  const nodes = [source, target, choice];
  const from = { x: 263, y: 210 }, to = { x: 552.333, y: 41.714 };
  const controlPoints = [{ x: 190, y: 155 }, { x: 500, y: 150 }, to];
  const offsets = controlPoints.flatMap((point, index) => ["x", "y"].map(axis =>
    point[axis] - (from[axis] + (to[axis] - from[axis]) * (index + 1) / 3)));
  const damaged = edge(source, target, { sourceSide: "top", targetSide: "top", autoRoute: true, manualCurve: { segments: [offsets] } });
  const links = [damaged, edge(source, choice, { autoRoute: true }), edge(choice, target, { autoRoute: true })];
  assert.equal(workflowLineCanBePlaced(nodes, from, to, damaged.manualCurve), false);
  const [recovered, , vertical] = routeWorkflowEdges(nodes, links);
  assert.equal(recovered.recovered, true);
  assert.deepEqual([recovered.sourceSide, recovered.targetSide, recovered.legs.length], ["top", "left", 2]);
  assert.equal(vertical.points.length, 2, "near alignment should render as one segment");
  const grab = recovered.points[Math.floor(recovered.points.length * .6)];
  const adjustment = beginLineAdjustment(recovered, lineHit(recovered, grab));
  const move = { x: grab.x - 12, y: grab.y - 20 };
  const curve = moveWorkflowLine(adjustment, move);
  assert(workflowLineCanBePlaced(nodes, adjustment.from, adjustment.to, curve));
  resetWorkflowLineShape(damaged);
  assert.equal(damaged.manualCurve, undefined);
  assert.equal(damaged.targetSide, undefined);
});

test("right-angle segments stay orthogonal when dragged and can be displayed as a curve", () => {
  const source = { id: "a", x: 100, y: 100, ...size("a") };
  const target = { id: "b", x: 460, y: 100, ...size("b") };
  const nodes = [source, target];
  const link = edge(source, target, { lineStyle: "orthogonal", autoRoute: true });
  const [initial] = routeWorkflowEdges(nodes, [link]);
  const grab = { x: 375, y: 143 };
  const shape = moveWorkflowSegment(initial.waypoints, 0, grab, { x: 395, y: 200 });
  const from = initial.points[0], to = initial.points.at(-1);
  const points = restoreWorkflowPolyline(from, to, shape);
  assert(workflowPolylineCanBePlaced(nodes, points, "right", "left"));
  assert(points.some(p => p.y === 200));
  const saved = { ...link, sourceSide: "right", targetSide: "left", manualPolyline: shape };
  const [corners] = routeWorkflowEdges(nodes, [saved]);
  assert.equal(corners.waypoints.length, 6);
  assert.doesNotMatch(corners.d, /C/);
  assert(corners.waypoints.every((point, i) => !i || point.x === corners.waypoints[i - 1].x || point.y === corners.waypoints[i - 1].y));
  const [curved] = routeWorkflowEdges(nodes, [{ ...saved, lineStyle: "curve" }]);
  assert.match(curved.d, / C/);
  assert.deepEqual(curved.points[0], from);
  assert.deepEqual(curved.points.at(-1), to);
});

test("stacked paper-analysis steps use bottom to top without making a feedback detour", () => {
  const source = { id: "verify", x: 1915.8, y: 98.4, ...size("verify") };
  const target = { id: "report", x: 1915, y: 261.6, ...size("report") };
  const nodes = [source, target], link = edge(source, target);
  const [automatic] = routeWorkflowEdges(nodes, [link]);
  assert.equal(automatic.sourceSide, "bottom");
  assert.equal(automatic.targetSide, "top");
  assert(automatic.points.every(point => point.y >= source.y + source.height - 1e-6 && point.y <= target.y + 1e-6));
  const grab = { x: automatic.center.x, y: automatic.center.y };
  const adjustment = beginLineAdjustment(automatic, lineHit(automatic, grab));
  const curve = moveWorkflowLine(adjustment, { x: grab.x + 25, y: grab.y });
  assert(workflowLineCanBePlaced(nodes, adjustment.from, adjustment.to, curve));
  assert(!workflowLineCanBePlaced(nodes, adjustment.from, adjustment.to,
    moveWorkflowLine(adjustment, { x: source.x + 20, y: source.y + 20 })));
  const [pinned] = routeWorkflowEdges(nodes, [{ ...link, sourceSide: "right", targetSide: "right" }]);
  assert.equal(pinned.points[0].x, source.x + source.width);
  assert.equal(pinned.points.at(-1).x, target.x + target.width);
});

test("ELK keeps the paper analysis chain ordered while placing a shortcut outside its lane", async () => {
  const workflow = graph(["prepare", "read", "analyze", "save", "verify", "report"], [
    edge(start, "prepare"), edge("prepare", "read", { condition: {} }), edge("prepare", "report"),
    edge("read", "analyze"), edge("analyze", "save"),
    edge("save", "read", { feedback: true }), edge("save", "verify"),
    edge("verify", "report"), edge("report", end),
  ]);
  const positions = await layoutWorkflow(workflow);
  const main = [start, "prepare", "read", "analyze", "save", "verify", "report", end].map(id => ({ id, ...positions.get(id), ...size(id) }));
  assert(main.every((node, index) => !index || node.x > main[index - 1].x));
  const centers = main.map(node => node.y + node.height / 2);
  assert(Math.max(...centers) - Math.min(...centers) < 40);
  const shortcut = { source: main[1], target: main.at(-2) };
  assertClear(routeWorkflowEdges(main, [shortcut])[0], main, shortcut);
});

test("a paper workflow fits a landscape or portrait canvas with separate ports and clear return and bypass paths", async () => {
  const ids = ["focus", "prepare", "read", "analyze", "save", "extract", "verify", "report"];
  const chain = [start, ...ids, end];
  const workflow = graph(ids, [...chain.slice(1).map((id, index) => edge(chain[index], id)),
    edge("save", "read", { feedback: true, label: "还有论文" }),
    edge("prepare", "report", { label: "无可分析论文" })]);
  for (const viewport of [{ width: 1000, height: 540 }, { width: 650, height: 780 }]) {
    const { positions, zoom } = await planWorkflowLayout(workflow, viewport);
    const nodes = [...positions].map(([id, point]) => ({ id, ...point, ...size(id) }));
    const byId = new Map(nodes.map(n => [n.id, n]));
    const edges = workflow.edges.map(e => ({ ...e, autoRoute: true, source: byId.get(e.source), target: byId.get(e.target) }));
    for (const node of nodes) {
      assert(node.x >= 0 && node.y >= 0 && (node.x + node.width) * zoom <= viewport.width && (node.y + node.height) * zoom <= viewport.height);
      for (const other of nodes.filter(n => n !== node))
        assert(node.x + node.width <= other.x || other.x + other.width <= node.x ||
          node.y + node.height <= other.y || other.y + other.height <= node.y);
    }
    const planned = routeOrthogonalWorkflow(nodes, edges);
    assert.equal(planned.routes.size, edges.length);
    assert.equal(planned.crossings, 0);
    const used = new Set();
    routeWorkflowEdges(nodes, edges).forEach((route, index) => {
      const e = edges[index];
      for (const port of [e.source.id + route.sourceSide, e.target.id + route.targetSide]) {
        assert(!used.has(port), "each incoming and outgoing connection has its own port");
        used.add(port);
      }
      assert(route.left >= 0 && route.right * zoom <= viewport.width && route.top >= 0 && route.bottom * zoom <= viewport.height);
      assertClear(route, nodes, e);
    });
  }
});
