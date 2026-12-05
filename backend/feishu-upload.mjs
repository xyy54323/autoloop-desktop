import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

export const maxTaskAttachments = 5;
const maxFileBytes = 20 * 1024 * 1024;
const uploadRoute = /^\/feishu-upload\/([A-Za-z0-9_-]{43})(?:\/(files)(?:\/([0-9a-f-]{36}))?)?$/;
const fileId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class FeishuUploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function localName(name) {
  const base = path.win32.basename(name).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_");
  const extension = path.extname(base).slice(0, 16);
  const stem = base.slice(0, base.length - path.extname(base).length);
  return `${Array.from(stem).slice(0, 72).join("")}${extension}`.replace(/[. ]+$/g, "") || "附件";
}

export function taskAttachmentPath(home, file) {
  if (!fileId.test(file.id) || typeof file.name !== "string") throw new Error("附件记录无效。");
  return path.join(home, "desk", "feishu-attachments", `${file.id}-${localName(file.name)}`);
}

export async function saveTaskAttachment(home, name, bytes) {
  const file = { id: randomUUID(), name: localName(name), size: bytes.length };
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

async function readUpload(request) {
  const tooLarge = () => new FeishuUploadError(413, "单个文件最多 20 MB。");
  if (Number(request.headers["content-length"]) > maxFileBytes) throw tooLarge();
  let name;
  try { name = decodeURIComponent(request.headers["x-autoloop-filename"] || ""); }
  catch { throw new FeishuUploadError(400, "文件名无效。"); }
  if (!name.trim()) throw new FeishuUploadError(400, "请选择文件。");
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxFileBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return { name, bytes: Buffer.concat(chunks, size) };
}

export function feishuUploadLinks(origin, publicOrigin, token) {
  function link(base, mode) {
    const url = new URL("https://applink.feishu.cn/client/web_url/open");
    url.searchParams.set("mode", mode);
    url.searchParams.set("url", new URL(`/feishu-upload/${token}`, base).href);
    return url.href;
  }
  const desktop = link(publicOrigin || origin, "sidebar-semi");
  const mobile = publicOrigin ? link(publicOrigin, "window") : "lark://msgcard/unsupported_action";
  return { default_url: desktop, pc_url: desktop, android_url: mobile, ios_url: mobile };
}

export async function startFeishuUpload({ port = 53657, publicOrigin, files, addFile, removeFile }) {
  const publicUrl = publicOrigin ? new URL(publicOrigin) : null;
  if (publicUrl && (publicUrl.protocol !== "https:" || publicUrl.href !== `${publicUrl.origin}/`))
    throw new Error("飞书附件公网入口须为 HTTPS 域名，且不带路径或参数。");
  const html = await readFile(new URL("./feishu-upload.html", import.meta.url), "utf8");
  let local;
  const server = createServer({ requestTimeout: 60000, headersTimeout: 10000 }, async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
    };
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const match = uploadRoute.exec(request.url || "");
      if (!match || ![local.host, publicUrl?.host].includes(request.headers.host))
        throw new FeishuUploadError(404, "上传链接无效、已过期或任务已提交。");
      const [, token, subresource, id] = match;
      const attached = await files(token);
      if (!attached) throw new FeishuUploadError(404, "上传链接无效、已过期或任务已提交。");
      if (request.method === "GET" && !subresource) {
        const nonce = randomUUID();
        response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'`);
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html.replace("PAGE_SCRIPT_NONCE", nonce));
        return;
      }
      if (request.method === "GET" && subresource && !id) return json(200, { files: attached });
      if (!subresource || request.headers["x-autoloop-upload"] !== "1" ||
          ![local.origin, publicUrl?.origin].filter(Boolean).includes(request.headers.origin))
        throw new FeishuUploadError(403, "请在附件页面操作。");
      if (request.method === "POST" && !id) {
        if (attached.length >= maxTaskAttachments) throw new FeishuUploadError(409, "一项任务最多上传 5 个附件。");
        const { name, bytes } = await readUpload(request);
        return json(201, { files: await addFile(token, name, bytes) });
      }
      if (request.method === "DELETE" && id && fileId.test(id)) return json(200, { files: await removeFile(token, id) });
      throw new FeishuUploadError(405, "不支持此操作。");
    } catch (error) {
      response.setHeader("Connection", "close");
      json(error instanceof FeishuUploadError ? error.status : 500, {
        error: error instanceof FeishuUploadError ? error.message : "附件操作失败，请稍后重试。",
      });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  local = new URL(`http://127.0.0.1:${server.address().port}`);
  server.unref();
  return {
    origin: local.origin,
    links: token => feishuUploadLinks(local.origin, publicUrl?.origin, token),
    close() { server.close(); server.closeAllConnections(); },
  };
}
