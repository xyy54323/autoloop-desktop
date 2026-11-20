import { appendFile } from "node:fs/promises";

const job = JSON.parse(process.env.AUTOLOOP_PAPER_SEGMENT);
try {
  process.stdin.setEncoding("utf8");
  let source = "";
  for await (const chunk of process.stdin) source += chunk;
  const response = await fetch(job.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${job.token}`, "Content-Type": "text/plain; charset=utf-8" },
    body: source,
  });
  if (!response.ok) throw new Error("Agent 节点未返回译文");
  process.stdout.write((await response.text()).trim());
} catch {
  await appendFile(job.failures, "DeepSeek Harness did not return a translation.\n");
  console.error("DeepSeek Harness 未能完成论文片段翻译。");
  process.exitCode = 1;
}
