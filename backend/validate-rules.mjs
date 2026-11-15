import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
try {
  const { parseRules } = await import(
    pathToFileURL(path.join(process.argv[3], "protocol/rules.ts")).href
  );
  parseRules(
    await readFile(process.argv[2], "utf8"),
    Date.now(),
    "Asia/Shanghai",
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
