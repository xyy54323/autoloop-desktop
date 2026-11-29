import { runVisuals } from "../shared/run-visuals.mjs";
import { NODE_TYPES } from "../shared/workflows.mjs";
import { routeWorkflowEdges, workflowEdgeLabel } from "../shared/workflow-edge.mjs";

const palette = {
  pending: ["#ffffff", "#b7c1cc", "#536477"],
  running: ["#e7f3ff", "#2472ae", "#154d78"],
  completed: ["#ecf6ef", "#4b8463", "#28513a"],
  waiting: ["#fff4db", "#ac6b16", "#754909"],
  paused: ["#fff2df", "#bc7526", "#975710"],
  failed: ["#ffeeec", "#b24740", "#832f29"],
  stopped: ["#f0f2f6", "#7c8593", "#495462"],
};

const clip = (value, length) => {
  const chars = Array.from(String(value ?? "").replace(/\s+/gu, " ").trim());
  return chars.length > length ? chars.slice(0, length - 1).join("") + "…" : chars.join("");
};
function nodeLabel(text, maxWidth) {
  let width = 0;
  let label = "";
  for (const character of text.replace(/\s+/gu, " ")) {
    width += /^[\u0000-\u007f]$/u.test(character) ? .56 : 1;
    if (width > maxWidth) return label.trimEnd() + "…";
    label += character;
  }
  return label;
}
const xml = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
const coordinate = (value, fallback) => Number.isFinite(value) ? value : fallback;

export function workflowProgressGraph(run, agents = []) {
  const graph = run?.workflow;
  if (!graph?.nodes?.length || !Array.isArray(graph.edges)) return null;
  const visual = runVisuals(run);
  const maxX = Math.max(300, ...graph.nodes.map(node => coordinate(node.x, 300)));
  const node = (id, name, x, y, status, detail = "") => ({
    id, name, x, y, status, detail,
    width: id.startsWith("__") ? 90 : 190,
    height: id.startsWith("__") ? 54 : 86,
  });
  const nodes = [
    node("__start__", "开始", coordinate(graph.positions?.start?.x, 40), coordinate(graph.positions?.start?.y, 100),
      visual.nodes.size || visual.edges.size ? "completed" : "pending"),
    ...graph.nodes.map(item => {
      const agent = item.type === "agent" && agents.find(agent => agent.id === item.agentId)?.name;
      const detail = [NODE_TYPES[item.type], agent].filter(Boolean).join(" · ");
      return node(item.id, item.name, coordinate(item.x, 300), coordinate(item.y, 100),
        visual.nodes.get(item.id)?.status || "pending", detail);
    }),
    node("__end__", "结束", coordinate(graph.positions?.end?.x, maxX + 270), coordinate(graph.positions?.end?.y, 100),
      run.status === "done" ? "completed" : "pending"),
  ];
  const byId = new Map(nodes.map(node => [node.id, node]));
  const conditional = new Set(graph.edges.filter(edge => edge.condition).map(edge => edge.source));
  const edges = graph.edges.filter(edge => byId.has(edge.source) && byId.has(edge.target)).map(edge => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    const taken = visual.edges.has(`${edge.source}:${edge.target}`);
    const label = clip(workflowEdgeLabel(edge, conditional.has(edge.source)), 30);
    return { source, target, sourceSide: edge.sourceSide, targetSide: edge.targetSide, autoRoute: edge.autoRoute,
      feedback: edge.feedback, bendOffset: edge.bendOffset, manualCurve: edge.manualCurve, manualPolyline: edge.manualPolyline,
      lineStyle: edge.lineStyle, labelOffset: edge.labelOffset, label,
      status: taken ? ["running", "paused"].includes(target.status) ? target.status : "completed" : "pending" };
  });
  const current = nodes.filter(node => node.status === "running" || node.status === "waiting")
    .map(node => node.name).join("、");
  return { nodes, edges, current };
}

export function workflowGraphSvg({ nodes, edges }) {
  const routes = routeWorkflowEdges(nodes, edges);
  const left = Math.min(...nodes.map(node => node.x), ...routes.map(route => route.left)) - 32;
  const top = Math.min(...nodes.map(node => node.y), ...routes.map(route => route.top)) - 38;
  const right = Math.max(...nodes.map(node => node.x + node.width), ...routes.map(route => route.right)) + 32;
  const bottom = Math.max(...nodes.map(node => node.y + node.height), ...routes.map(route => route.bottom)) + 32;
  const scale = Math.min(1.5, 1500 / (right - left), 1100 / (bottom - top));
  const width = Math.ceil((right - left) * scale);
  const height = Math.ceil((bottom - top) * scale);
  const arrows = ["pending", "running", "completed", "paused"].map(status =>
    `<marker id="arrow-${status}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M1 1l7 3.5-7 3.5" fill="none" stroke="${palette[status][1]}"/></marker>`).join("");
  const lines = edges.map(({ status, label }, index) => {
    const { d, labelX, labelY } = routes[index];
    return `<path d="${d}" fill="none" stroke="${palette[status][1]}" stroke-width="${status === "pending" ? 1.6 : 2.5}" stroke-linejoin="round" marker-end="url(#arrow-${status})"/>` +
      (label ? `<text x="${labelX}" y="${labelY}" text-anchor="middle" font-size="14" fill="${palette[status][2]}" paint-order="stroke" stroke="#f7f9fb" stroke-width="4">${xml(label)}</text>` : "");
  }).join("");
  const boxes = nodes.map(node => {
    const [fill, stroke, ink] = palette[node.status] || palette.pending;
    const system = node.id.startsWith("__");
    const x = system ? node.width / 2 : 15;
    return `<g transform="translate(${node.x},${node.y})" fill="${ink}"><rect width="${node.width}" height="${node.height}" rx="${system ? 26 : 10}" fill="${fill}" stroke="${stroke}" stroke-width="${node.status === "running" || node.status === "waiting" ? 3 : 1.5}"/><text x="${x}" y="${system ? 34 : 33}" text-anchor="${system ? "middle" : "start"}" font-size="19" font-weight="600">${xml(nodeLabel(node.name, 8.2))}</text>${node.detail ? `<text x="15" y="62" font-size="14">${xml(nodeLabel(node.detail, 11.4))}</text>` : ""}</g>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${left} ${top} ${right - left} ${bottom - top}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif"><defs>${arrows}<pattern id="grid" width="19" height="19" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.05" fill="#dae2eb"/></pattern></defs><rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" fill="#f7f9fb"/><rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" fill="url(#grid)"/>${lines}${boxes}</svg>`;
  return { svg, width, height };
}

export async function renderWorkflowGraph(graph) {
  const { renderAsync } = await import("@resvg/resvg-js");
  const { svg } = workflowGraphSvg(graph);
  const image = await renderAsync(svg, { languages: ["zh-CN", "en"] });
  return image.asPng();
}
