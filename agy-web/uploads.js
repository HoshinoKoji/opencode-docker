import { mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { detectMimeType } from "./local-files.js";

export const DEFAULT_UPLOADS_SUBDIR = ".uploads";
export const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_UPLOAD_FILES_PER_REQUEST = 20;

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isWithinDir(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeRealpath(p) {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Sanitize a client-provided filename while preserving Unicode characters
 * (e.g. CJK note titles) and its file extension.
 */
export function sanitizeUploadFilename(rawName) {
  const str = String(rawName || "");
  // Strip any directory segments across POSIX and Windows separators.
  const base = str.split(/[/\\]+/).pop() || "";
  // Remove control chars, NUL, and delimiter characters used by inline file tags.
  let cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[[\]|<>:"?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  // Strip leading dots/spaces so uploads cannot create hidden dotfiles or "..".
  cleaned = cleaned.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (!cleaned) return "upload";

  const ext = path.extname(cleaned);
  const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const safeExt = ext.length <= 24 ? ext : ext.slice(0, 24);
  const maxStemLen = Math.max(1, 160 - safeExt.length);
  const safeStem = (stem || "upload").slice(0, maxStemLen).replace(/[.\s]+$/, "") || "upload";
  return `${safeStem}${safeExt}`;
}

/**
 * Resolve the workspace upload directory. Defaults to `<effectiveCwd>/.uploads`.
 */
export async function resolveUploadTarget({
  defaultCwd,
  requestedCwd = "",
  uploadsDir = "",
  extraRoots = [],
  restrictToRoots = false,
} = {}) {
  const fallbackRoot = path.resolve(defaultCwd || process.cwd());

  if (typeof uploadsDir === "string" && uploadsDir.trim()) {
    const resolvedUploads = path.resolve(fallbackRoot, uploadsDir.trim());
    await mkdir(resolvedUploads, { recursive: true });
    const realUploads = await safeRealpath(resolvedUploads);
    const realFallback = await safeRealpath(fallbackRoot);
    const relDir = isWithinDir(realUploads, realFallback)
      ? path.relative(realFallback, realUploads).split(path.sep).join("/")
      : "";
    return {
      workspaceDir: fallbackRoot,
      uploadDir: realUploads,
      relativeDir: relDir,
    };
  }

  let effectiveCwd = fallbackRoot;
  if (typeof requestedCwd === "string" && requestedCwd.trim()) {
    const raw = requestedCwd.trim();
    if (raw.includes("\0")) {
      throw makeHttpError(400, "上传目录包含非法字符。");
    }
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(fallbackRoot, raw);
    let candidateReal;
    try {
      candidateReal = await realpath(candidate);
      const st = await stat(candidateReal);
      if (!st.isDirectory()) {
        throw makeHttpError(400, "上传目标工作区不是目录。");
      }
    } catch (err) {
      if (err?.status) throw err;
      throw makeHttpError(400, "上传目标工作区目录不存在。");
    }

    const allowedRoots = [fallbackRoot, ...(Array.isArray(extraRoots) ? extraRoots : [])]
      .filter((r) => typeof r === "string" && r.trim())
      .map((r) => path.resolve(r));
    const allowedRealRoots = [];
    for (const r of allowedRoots) {
      allowedRealRoots.push(await safeRealpath(r));
    }

    if (restrictToRoots && !allowedRealRoots.some((root) => isWithinDir(candidateReal, root))) {
      throw makeHttpError(403, "上传目录位于允许的工作区范围之外。");
    }
    effectiveCwd = candidateReal;
  }

  const realWorkspace = await safeRealpath(effectiveCwd);
  const uploadCandidate = path.join(realWorkspace, DEFAULT_UPLOADS_SUBDIR);
  await mkdir(uploadCandidate, { recursive: true });
  const realUploadDir = await safeRealpath(uploadCandidate);
  if (!isWithinDir(realUploadDir, realWorkspace)) {
    throw makeHttpError(403, "上传目录不能通过符号链接指向工作区之外。");
  }

  return {
    workspaceDir: realWorkspace,
    uploadDir: realUploadDir,
    relativeDir: DEFAULT_UPLOADS_SUBDIR,
  };
}

async function writeUniqueFile(dir, sanitizedName, bytes) {
  const ext = path.extname(sanitizedName);
  const stem = ext ? sanitizedName.slice(0, -ext.length) : sanitizedName;

  for (let attempt = 1; attempt <= 1000; attempt++) {
    const candidateName = attempt === 1 ? sanitizedName : `${stem}-${attempt}${ext}`;
    const fullPath = path.join(dir, candidateName);
    let handle = null;
    try {
      handle = await open(fullPath, "wx");
      await handle.writeFile(bytes);
      return { name: candidateName, fullPath };
    } catch (err) {
      if (err?.code === "EEXIST") continue;
      throw err;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }
  throw makeHttpError(409, `文件 ${sanitizedName} 重名次数过多，无法保存。`);
}

/**
 * Save one or more uploaded File / Blob-like objects losslessly to the workspace upload dir.
 * @param {Array<{ name?: string, type?: string, size?: number, arrayBuffer: () => Promise<ArrayBuffer> }>} entries
 */
export async function saveUploadedFiles(entries, options = {}) {
  const maxFileBytes = Number(options.maxFileBytes) > 0 ? Number(options.maxFileBytes) : MAX_UPLOAD_FILE_BYTES;
  const maxFiles = Number(options.maxFiles) > 0 ? Number(options.maxFiles) : MAX_UPLOAD_FILES_PER_REQUEST;

  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (list.length === 0) {
    throw makeHttpError(400, "未收到任何上传文件。");
  }
  if (list.length > maxFiles) {
    throw makeHttpError(400, `单次最多上传 ${maxFiles} 个文件。`);
  }

  const target = await resolveUploadTarget(options);
  const saved = [];

  for (const entry of list) {
    const originalName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "upload";
    if (Number.isFinite(entry.size) && entry.size > maxFileBytes) {
      const limitMb = Math.round(maxFileBytes / (1024 * 1024));
      throw makeHttpError(413, `文件 ${originalName} 超过 ${limitMb} MB 大小限制。`);
    }
    const arrayBuf = await entry.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    if (bytes.byteLength > maxFileBytes) {
      const limitMb = Math.round(maxFileBytes / (1024 * 1024));
      throw makeHttpError(413, `文件 ${originalName} 超过 ${limitMb} MB 大小限制。`);
    }

    const sanitized = sanitizeUploadFilename(originalName);
    const { name, fullPath } = await writeUniqueFile(target.uploadDir, sanitized, bytes);
    const relFromWorkspace = target.relativeDir
      ? `${target.relativeDir}/${name}`
      : path.relative(target.workspaceDir, fullPath).split(path.sep).join("/");
    const detectedMime = detectMimeType(name);
    const mimeType =
      detectedMime !== "application/octet-stream"
        ? detectedMime
        : (typeof entry.type === "string" && entry.type.trim() ? entry.type.trim() : detectedMime);

    saved.push({
      name,
      originalName,
      path: fullPath,
      relativePath: relFromWorkspace && !relFromWorkspace.startsWith("..") ? relFromWorkspace : fullPath,
      size: bytes.byteLength,
      mimeType,
    });
  }

  return {
    dir: target.uploadDir,
    relativeDir: target.relativeDir,
    files: saved,
  };
}
