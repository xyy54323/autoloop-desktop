const quota = /(?:usage limit|insufficient_quota|quota exceeded|额度|配额)/i;
const rate = /(?:rate limit|too many requests|HTTP\s*429|\b429\b)/i;
const auth = /(?:not logged in|login required|unauthorized|invalid api key|HTTP\s*401|\b401\b|未登录|凭据失效)/i;
const timeout = /(?:timed out|timeout|超时)/i;

export function agentFailureText(value, prefix = "") {
  const raw = String(value ?? "").trim();
  if (!raw) return prefix ? `${prefix}：没有返回原因。` : "没有返回原因。";
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const detail = Array.from(lines.find(line => !/^(?:Traceback|File\s")/.test(line)) || lines[0] || raw)
    .slice(0, 600).join("");
  const sentence = /[。.!?！？]$/.test(detail) ? detail : `${detail}。`;
  if (quota.test(raw)) return `模型额度已用完。${sentence}请在模型账户充值或额度恢复后重试。`;
  if (rate.test(raw)) return `模型请求频率达到上限。${sentence}请稍后重试。`;
  if (auth.test(raw)) return `Agent 未登录或凭据失效。${sentence}请在 Autoloop 的 Agent 设置里重新登录。`;
  if (timeout.test(raw)) return `Agent 调用超时。${sentence}`;
  return prefix ? `${prefix}：${sentence}` : sentence;
}
