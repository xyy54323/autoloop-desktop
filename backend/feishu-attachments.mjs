import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";

export const maxTaskAttachments = 5;
export const maxFileBytes = 20 * 1024 * 1024;
export const validFileKey = key => typeof key === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,160}$/.test(key);
const fileId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function attachmentName(name) {
  const base = path.win32.basename(name).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_");
  const extension = path.extname(base).slice(0, 16);
  const stem = base.slice(0, base.length - path.extname(base).length);
  return `${Array.from(stem).slice(0, 72).join("")}${extension}`.replace(/[. ]+$/g, "") || "附件";
}

export function taskAttachmentPath(home, file) {
  if (!fileId.test(file.id) || typeof file.name !== "string") throw new Error("附件记录无效。");
  return path.join(home, "desk", "feishu-attachments", `${file.id}-${attachmentName(file.name)}`);
}

export async function saveTaskAttachment(home, name, bytes) {
  const file = { id: randomUUID(), name: attachmentName(name), size: bytes.length };
  const target = taskAttachmentPath(home, file);
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error("附件保存目录不可用。");
  const handle = await open(target, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes); }
    finally { await handle.close(); }
  } catch (error) {
    await unlink(target).catch(() => {});
    throw error;
  }
  return file;
}

export async function removeTaskAttachment(home, file) {
  const target = taskAttachmentPath(home, file);
  if (!(await lstat(path.dirname(target)).catch(() => null))?.isDirectory()) return;
  await unlink(target).catch(() => {});
}
