import { feishuDispatchPrefix, feishuSource, feishuWorkspaceId } from "./feishu.mjs";

export const eventType = /^[a-z][a-z0-9_.-]{0,63}$/;
const manualType = /^desk\.[a-f0-9]{8}$/;
const internalTypes = new Set(["run.manual", "schedule.tick", "card.answered", "timer.due"]);

export function eventTrigger(when) {
  if (!when?.source || !Array.isArray(when.types) || !when.types.length) return null;
  if (when.source === "local" && when.types.length === 1 && manualType.test(when.types[0])) return null;
  return { source: when.source, types: when.types };
}

export function taskEventWhen(input) {
  const types = typeof input.eventTypes === "string" ? input.eventTypes.split(/[,，]/).map(value => value.trim()) : [];
  if (!input.eventSource || input.eventSource === "schedule") throw new Error("请选择事件来源。");
  if (!types.length || types.length > 30 || types.some(type => !eventType.test(type) || manualType.test(type) || internalTypes.has(type)))
    throw new Error("事件类型以小写字母开头，可使用小写字母、数字、点、下划线和连字符。");
  return { source: input.eventSource, types: [...new Set(types)] };
}

export function sameEventTrigger(left, right) {
  return left?.source === right?.source && Array.isArray(left?.types) && Array.isArray(right?.types)
    && left.types.length === right.types.length && left.types.every((type, index) => type === right.types[index]);
}

export function matchesEventType(patterns, type) {
  return patterns?.some(pattern => pattern === type || pattern === "*" || pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));
}

export function externalEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.filter(event => typeof event?.source === "string" && typeof event.type === "string" &&
      eventType.test(event.type) && !internalTypes.has(event.type))
    .map(event => {
      if (event.source !== feishuSource || !event.type.startsWith("workspace.") ||
          !feishuWorkspaceId.test(event.type.slice("workspace.".length)) ||
          typeof event.detail !== "string" || !event.detail.startsWith(feishuDispatchPrefix)) return event;
      try {
        const { userRequest, imageNotes } = JSON.parse(event.detail.slice(feishuDispatchPrefix.length));
        return {
          ...event,
          ...(typeof userRequest === "string" && { userRequest }),
          ...(typeof imageNotes === "string" && { imageNotes }),
        };
      } catch { return event; }
    });
}
