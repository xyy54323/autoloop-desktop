import { eventTrigger } from "./task-events.mjs";

const defaults = {
  mode: "manual",
  time: "09:00",
  weekday: "1",
  monthday: "1",
  minute: "0",
  cron: "",
};

function numberIn(value, min, max, label) {
  if (!/^\d{1,2}$/.test(String(value ?? "")))
    throw new Error(`请选择有效的${label}。`);
  const number = Number(value);
  if (number < min || number > max) throw new Error(`请选择有效的${label}。`);
  return number;
}

export function scheduleOf(task) {
  const cron = task?.when?.cron;
  const trigger = eventTrigger(task?.when);
  if (trigger) return { ...defaults, mode: "event", eventSource: trigger.source, eventTypes: trigger.types.join(", ") };
  if (!cron) return { ...defaults };
  const fields = cron.trim().split(/\s+/);
  const advanced = { ...defaults, mode: "cron", cron };
  if (
    fields.length !== 5 ||
    !/^\d{1,2}$/.test(fields[0]) ||
    Number(fields[0]) > 59
  )
    return advanced;
  const [minute, hour, day, month, weekday] = fields;
  if (hour === "*" && day === "*" && month === "*" && weekday === "*")
    return {
      ...defaults,
      mode: "hourly",
      minute: String(Number(minute)),
      cron,
    };
  if (!/^\d{1,2}$/.test(hour) || Number(hour) > 23 || month !== "*")
    return advanced;
  const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (day === "*" && weekday === "*")
    return { ...defaults, mode: "daily", time, cron };
  if (day === "*" && /^[0-7]$/.test(weekday))
    return {
      ...defaults,
      mode: "weekly",
      time,
      weekday: String(Number(weekday) % 7),
      cron,
    };
  if (
    weekday === "*" &&
    /^\d{1,2}$/.test(day) &&
    Number(day) >= 1 &&
    Number(day) <= 31
  )
    return {
      ...defaults,
      mode: "monthly",
      time,
      monthday: String(Number(day)),
      cron,
    };
  return advanced;
}

export function scheduleCron(input) {
  if (input.schedule === "manual") return null;
  if (input.schedule === "cron") {
    if (
      typeof input.cron !== "string" ||
      !input.cron.trim() ||
      input.cron.length > 100
    )
      throw new Error("请填写有效的 Cron 表达式。");
    return input.cron.trim();
  }
  if (input.schedule === "hourly")
    return `${numberIn(input.minute ?? "0", 0, 59, "分钟")} * * * *`;
  if (!["daily", "weekly", "monthly"].includes(input.schedule))
    throw new Error("请选择执行时间。");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time ?? ""))
    throw new Error("请选择有效时间。");
  const [hour, minute] = input.time.split(":").map(Number);
  if (input.schedule === "weekly")
    return `${minute} ${hour} * * ${numberIn(input.weekday, 0, 6, "星期")}`;
  if (input.schedule === "monthly")
    return `${minute} ${hour} ${numberIn(input.monthday, 1, 31, "日期")} * *`;
  return `${minute} ${hour} * * *`;
}
