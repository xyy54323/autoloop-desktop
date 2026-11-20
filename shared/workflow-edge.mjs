export function workflowEdgeCurve(source, target, feedback) {
  const x1 = source.x + source.width;
  const y1 = source.y + source.height / 2;
  const x2 = target.x;
  const y2 = target.y + target.height / 2;
  const labelX = (x1 + x2) / 2;
  if (!feedback || target.x >= source.x) {
    const delta = Math.max(60, Math.abs(x2 - x1) * .5);
    return { d: `M${x1},${y1} C${x1 + delta},${y1} ${x2 - delta},${y2} ${x2},${y2}`, labelX, labelY: (y1 + y2) / 2 - 13 };
  }
  const top = Math.min(source.y, target.y);
  const above = y1 < y2 && top >= 34;
  const lane = above ? top - 26 : Math.max(source.y + source.height, target.y + target.height) + 26;
  const step = above ? -12 : 12;
  const right = x1 + 27;
  const left = x2 - 30;
  const d = [
    `M${x1},${y1} H${right - 12} Q${right},${y1} ${right},${y1 + step}`,
    `V${lane - step} Q${right},${lane} ${right - 12},${lane} H${left + 12}`,
    `Q${left},${lane} ${left},${lane - step} V${y2 + step} Q${left},${y2} ${left + 12},${y2} H${x2}`,
  ].join(" ");
  return { d, labelX, labelY: lane + (above && lane >= 20 ? -7 : 16) };
}
