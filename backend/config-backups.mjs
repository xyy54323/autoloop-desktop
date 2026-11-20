import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";

const slots = Array.from({ length: 64 }, (_, index) => `${String(index + 1).padStart(2, "0")}.json`);

export async function backupConfiguration(root, content) {
  const directory = path.join(root, "rolling");
  await mkdir(directory, { recursive: true });
  const used = new Set(await readdir(directory));
  let slot = slots.find(name => !used.has(name));
  if (!slot) {
    const files = await Promise.all(slots.map(async name =>
      ({ name, modified: (await stat(path.join(directory, name), { bigint: true })).mtimeNs })));
    slot = files.reduce((oldest, file) => file.modified < oldest.modified ? file : oldest).name;
  }
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await replaceFile(temporary, path.join(directory, slot));
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
