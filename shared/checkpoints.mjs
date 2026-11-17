export function checkpointTitle(item, workflow) {
  const names = new Map((workflow?.nodes || []).map(node => [node.id, node.name || node.id]));
  if (item.nodes?.length) return item.nodes.map(id => names.get(id) || id).join("、") + " · 完成";
  if (item.step < 0) return "输入准备";
  if (item.step === 0) return "开始";
  return "保存进度";
}

export function checkpointNext(item, workflow) {
  const names = new Map((workflow?.nodes || []).map(node => [node.id, node.name || node.id]));
  return item.next.map(id => names.get(id) || id).join("、");
}
