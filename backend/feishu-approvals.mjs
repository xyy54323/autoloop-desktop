import { createHash } from "node:crypto";
import { approvalSession } from "../shared/approval-card.mjs";
import { workflowApprovalIdentity } from "../shared/workflow-approval.mjs";
import { approvalCard } from "./feishu-cards.mjs";

// Feishu JSON 2.0 cards can be answered and updated for 14 days.
const cardLifetime = 14 * 24 * 60 * 60 * 1000;
const approvalFormVersion = 1;
export const isFeishuMessageId = id => typeof id === "string" && /^om_[a-zA-Z0-9_-]{1,100}$/.test(id);

export function sameApproval(card, delivery) {
  return Boolean(card && delivery && card.createdAt === delivery.createdAt && card.about === delivery.about);
}

function resolutionFor(card) {
  const chosen = card?.options?.[card.choice];
  const status = chosen ? `已选择「${chosen}」。` : "这项审核已处理。";
  return card?.answer ? `${status}\n审核意见：${card.answer}` : status;
}

export async function syncFeishuApprovals({ desk, transport, settings, offset }) {
  const { cards, recentCards = [] } = await desk.request("/v1/state");
  const open = new Map(cards.filter(card => approvalSession(card)).map(card => [String(card.id), card]));
  const recent = new Map(recentCards.map(card => [String(card.id), card]));
  const approvals = { ...settings.approvals };
  const now = Date.now();
  const due = [...new Set([...open.keys(), ...Object.keys(approvals)])].filter(id => {
    const existing = approvals[id];
    return !sameApproval(open.get(id), existing) || existing.formVersion !== approvalFormVersion || now - existing.sentAt >= cardLifetime;
  });
  if (!due.length) return { offset: 0 };

  const start = offset % due.length;
  const batch = due.slice(start).concat(due.slice(0, start)).slice(0, 5);
  let changed = false;
  const results = await Promise.allSettled(batch.map(async id => {
    const card = open.get(id);
    const existing = approvals[id];
    if (existing && !sameApproval(card, existing)) {
      if (now - existing.sentAt < cardLifetime) {
        const closed = recent.get(id);
        await transport.updateCard(existing.messageId, approvalCard({
          ...existing, resolution: resolutionFor(sameApproval(closed, existing) ? closed : null),
        }));
      }
      delete approvals[id];
      changed = true;
      return;
    }
    if (!card) return;
    const session = approvalSession(card);
    const run = await desk.platform.runRecord(session).catch(() => null);
    if (run?.status !== "waiting" || !run.interrupt ||
      workflowApprovalIdentity(session, run.interrupt.id).about !== card.about ||
      !run.workflow?.nodes.some(node => node.type === "approval" && node.id === run.interrupt.node)) return;
    const delivery = { title: card.title, workflow: run.workflow.name, createdAt: card.createdAt, about: card.about, sentAt: now, formVersion: approvalFormVersion };
    if (existing && now - existing.sentAt < cardLifetime) {
      await transport.updateCard(existing.messageId, approvalCard({ ...card, ...delivery }));
      approvals[id] = { ...existing, formVersion: approvalFormVersion };
      changed = true;
      return;
    }
    const uuid = createHash("sha256")
      .update(JSON.stringify([settings.appId, settings.chat, id, card.createdAt, card.about, existing?.messageId]))
      .digest("hex").slice(0, 40);
    const sent = await transport.sendCard(settings.chat, approvalCard({ ...card, ...delivery }), uuid);
    if (!isFeishuMessageId(sent?.message_id)) throw new Error("飞书未返回审核卡片编号");
    approvals[id] = { ...delivery, messageId: sent.message_id };
    changed = true;
  }));
  return { approvals: changed ? approvals : undefined, offset: start + batch.length, failed: results.some(result => result.status === "rejected") };
}
