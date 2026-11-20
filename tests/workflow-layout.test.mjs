import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutWorkflow } from "../shared/workflow-layout.mjs";
import { routeWorkflowEdges } from "../shared/workflow-edge.mjs";
import { beginLineAdjustment, lineHit, lineSection, movedLineSection, sameLineSection, saveWorkflowLine, splitSegment } from "../shared/workflow-edge-edit.mjs";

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

test("the whole feedback lane stretches between its corners, including after saving and dragging again", () => {
  const source = { id: "translate", x: 815, y: 60, ...size("translate") };
  const target = { id: "batch", x: 510, y: 220, ...size("batch") };
  const links = [edge(source, target, { label: "取下一批", feedback: true })];
  const [original] = routeWorkflowEdges([source, target], links);
  const from = original.points[2], to = original.points[3];
  const grab = { x: from.x + (to.x - from.x) * .27, y: from.y };
  const hit = lineHit(original, grab);
  assert.equal(hit.index, 2);
  assert(Math.abs(hit.t - .27) < 1e-6);

  const pointer = { x: grab.x + 18, y: grab.y - 24 };
  const selected = beginLineAdjustment(original, hit);
  links[0].manualCurve = saveWorkflowLine(original, selected, movedLineSection(selected, pointer));
  const [edited] = routeWorkflowEdges([source, target], links);
  const close = (actual, expected) => Math.hypot(actual.x - expected.x, actual.y - expected.y) < 1e-6;
  assert(edited.points.some(point => close(point, pointer)));
  assert.deepEqual(edited.labelAnchor, original.labelAnchor);
  for (const index of [0, 1]) {
    assert(edited.segments[index].every((point, control) => close(point, original.segments[index][control])));
  }
  assert(edited.segments.at(-1).every((point, control) => close(point, original.segments.at(-1)[control])));
  assert.deepEqual(edited.points[0], original.points[0]);
  assert.deepEqual(edited.points.at(-1), original.points.at(-1));
  assert.deepEqual(edited.sectionEnds, [1, 2, 4, 5, 6]);
  const far = edited.points.find(point => point.x < from.x + (to.x - from.x) * .69 &&
    point.x > from.x + (to.x - from.x) * .78);
  assert(far && far.y < from.y - 4, "the far end of the same lane should also move");
  const resumed = beginLineAdjustment(edited, lineHit(edited, far));
  assert.deepEqual([resumed.start, resumed.end], [2, 4]);
  links[0].manualCurve = saveWorkflowLine(edited, resumed, movedLineSection(resumed, { x: far.x, y: far.y - 18 }));
  const [again] = routeWorkflowEdges([source, target], links);
  assert.equal(again.sectionEnds.length, original.sectionEnds.length);
  assert(close(again.segments[again.sectionEnds[2] - 1][2], to));
});

test("a branch has a shared stem up to the actual split and separate sections past it", () => {
  const split = { id: "batch", x: 320, y: 230, ...size("batch") };
  const translate = { id: "translate", x: 625, y: 70, ...size("translate") };
  const finish = { id: "summarize", x: 625, y: 230, ...size("summarize") };
  const links = [edge(split, translate), edge(split, finish)];
  const [branch, main] = routeWorkflowEdges([split, translate, finish], links);
  assert.deepEqual(branch.sectionEnds, [1, 2, 3]);
  assert.deepEqual(main.sectionEnds, [1, 2]);
  const grab = { x: 530, y: 273 };
  const a = beginLineAdjustment(branch, lineHit(branch, grab)), b = lineSection(main, lineHit(main, grab).index);
  assert(sameLineSection(branch, a, main, b));
  assert(!sameLineSection(branch, { start: 1, end: 2 }, main, { start: 1, end: 2 }));
  const replacement = movedLineSection(a, { x: 530, y: 315 });
  links[0].manualCurve = saveWorkflowLine(branch, a, replacement);
  links[1].manualCurve = saveWorkflowLine(main, b, replacement);
  const [editedBranch, editedMain] = routeWorkflowEdges([split, translate, finish], links);
  assert(sameLineSection(editedBranch, { start: 0, end: 2 }, editedMain, { start: 0, end: 2 }));
  assert.deepEqual(editedBranch.segments.at(-1), branch.segments.at(-1));
  assert.deepEqual(editedMain.segments.at(-1), main.segments.at(-1));
});

test("a visually continuous curve ignores old section markers and small control seams", () => {
  const source = { id: "source", x: 0, y: 100, ...size("source") };
  const target = { id: "target", x: 1000, y: 100, ...size("target") };
  const links = [edge(source, target)];
  const [original] = routeWorkflowEdges([source, target], links);
  const from = original.points[0];
  const [first, rest] = splitSegment(from, original.segments[0], .2);
  const [second, last] = splitSegment(first[2], rest, .6);
  second[0].y += 1;
  links[0].manualCurve = {
    ...saveWorkflowLine(original, { start: 0, end: 1 }, [first, second, last]),
    sectionEnds: [1, 2, 3],
  };
  const [visible] = routeWorkflowEdges([source, target], links);
  assert.deepEqual(visible.sectionEnds, [3]);
  const left = lineSection(visible, 0), right = lineSection(visible, 2);
  assert.deepEqual(left, right);
  assert.deepEqual(left, { start: 0, end: 3 });
});

test("shared curved geometry is detected anew after a connected node moves away", () => {
  const split = { id: "batch", x: 320, y: 230, ...size("batch") };
  const translate = { id: "translate", x: 625, y: 70, ...size("translate") };
  const finish = { id: "summarize", x: 625, y: 230, ...size("summarize") };
  const nodes = [split, translate, finish], links = [edge(split, translate), edge(split, finish)];
  const [branch, main] = routeWorkflowEdges(nodes, links);
  const grab = { x: 530, y: 273 };
  const adjusted = beginLineAdjustment(branch, lineHit(branch, grab));
  const replacement = movedLineSection(adjusted, { x: 530, y: 305 });
  const parts = splitSegment(branch.points[0], replacement[0], .42);
  links[0].manualCurve = saveWorkflowLine(branch, adjusted, [...parts, ...replacement.slice(1)]);
  links[1].manualCurve = saveWorkflowLine(main, { start: 0, end: 1 }, replacement);
  const [curvedBranch, curvedMain] = routeWorkflowEdges(nodes, links);
  assert.deepEqual(lineSection(curvedBranch, 0), { start: 0, end: 3 });
  assert.deepEqual(lineSection(curvedMain, 0), { start: 0, end: 2 });
  assert(sameLineSection(curvedBranch, lineSection(curvedBranch, 0), curvedMain, lineSection(curvedMain, 0)));

  finish.y += 95;
  const [newBranch, newMain] = routeWorkflowEdges(nodes, links);
  assert(!sameLineSection(newBranch, lineSection(newBranch, 0), newMain, lineSection(newMain, 0)));
  assert(!newMain.sectionEnds.includes(2), "the old split no longer divides the continuing curve");
});
