export function renderRunRow(run, escape, icon) {
  const attribute = run.workflow ? "data-flow-run" : "data-run";
  const status = run.statusClass === "completed" && run.statusLabel === "已完成"
    ? `<span class="history-completed" title="已完成" role="img" aria-label="已完成">${icon("check")}</span>`
    : `<span class="state-text ${escape(run.statusClass)}">${escape(run.statusLabel)}</span>`;
  return `<div class="history-entry"><button class="history-row" ${attribute}="${escape(run.id)}" aria-label="${escape(`${run.name}，${run.statusLabel}，查看详情`)}"><span class="history-copy"><span class="history-name">${escape(run.name)}</span><span class="history-result">${escape(run.summary)}</span></span><span class="history-trailing"><span class="history-card-top"><span class="history-reference">${escape(run.reference)}</span>${status}</span><span class="history-card-meta"><span class="history-agent">${icon("agent")}${escape(run.agent)}</span><time datetime="${escape(run.datetime)}">${escape(run.time)}</time>${icon("chevron")}</span></span></button>${run.canDelete ? `<button class="icon-button history-delete" data-delete-history="${run.workflow ? "workflow" : "native"}" data-history-id="${escape(run.id)}" data-history-created-at="${escape(run.datetime)}" aria-label="删除这条运行记录" title="删除记录">${icon("trash")}</button>` : ""}</div>`;
}
