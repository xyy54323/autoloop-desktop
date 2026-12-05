import { open, realpath } from "node:fs/promises";
import path from "node:path";

export const maxImageBytes = 8 * 1024 * 1024;
export const validImageKey = key => typeof key === "string" && /^img_[a-zA-Z0-9_-]{1,160}$/.test(key);

const imageError = message => Object.assign(new Error(message), { code: "FEISHU_IMAGE" });

export function imageType(bytes) {
  if (bytes.length > maxImageBytes) throw imageError("图片超过 8 MB。");
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw imageError("图片格式不受支持，请发送 PNG、JPEG、WebP 或 GIF。");
}

export async function boundedMedia(response, maxBytes, tooLarge) {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body || []) {
    length += chunk.length;
    if (length > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export async function boundedImage(response) {
  const bytes = await boundedMedia(response, maxImageBytes, () => imageError("图片超过 8 MB。"));
  return { bytes, type: imageType(bytes) };
}

export async function readWorkspaceImage(cwd, value) {
  if (typeof value !== "string" || !value.trim() || /\0/.test(value)) throw new Error("图片路径无效。");
  const folder = await realpath(cwd);
  const file = await realpath(path.resolve(folder, value));
  const relative = path.relative(folder, file);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("图片须位于当前任务的工作区。");
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxImageBytes) throw new Error("图片不可读取或超过 8 MB。");
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error("图片在读取时发生变化，请重试。");
    const bytes = buffer.subarray(0, bytesRead);
    return { bytes, type: imageType(bytes) };
  } finally {
    await handle.close();
  }
}
