import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MEME_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_MEME_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CATEGORY = "未分类";
const MANIFEST_FILENAME = "manifest.json";

const EXT_TO_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const MIME_TO_EXT = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function isValidMemeId(id) {
  return typeof id === "string" && MEME_ID_RE.test(id);
}

export function resolveMemesDir(cwd, configuredDir = "") {
  const baseCwd = path.resolve(cwd || process.cwd());
  if (typeof configuredDir === "string" && configuredDir.trim()) {
    return path.resolve(baseCwd, configuredDir.trim());
  }
  return path.join(baseCwd, ".media", "memes");
}

function sniffAllowedImageMime(bytes) {
  if (!bytes || bytes.length < 4) return "";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "";
}

function normalizeDeclaredMime(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const lower = raw.trim().toLowerCase().split(";")[0].trim();
  if (lower === "image/jpg") return "image/jpeg";
  return lower;
}

function normalizeTags(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string") {
    list = raw.split(/[,，]/);
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = String(item ?? "").trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag.slice(0, 40));
  }
  return out;
}

function normalizeCategory(raw) {
  if (typeof raw !== "string") return DEFAULT_CATEGORY;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 40) : DEFAULT_CATEGORY;
}

function filenameStem(filename) {
  const base = path.basename(String(filename || ""));
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function slugifyCandidate(text) {
  const ascii = String(text || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "");
  return ascii.slice(0, 56);
}

function allocateUniqueSlug(preferredBase, usedIds, fallbackHashSeed = "") {
  let base = slugifyCandidate(preferredBase);
  if (!base) {
    const hash = fallbackHashSeed
      ? crypto.createHash("sha1").update(String(fallbackHashSeed)).digest("hex").slice(0, 8)
      : crypto.randomBytes(4).toString("hex");
    base = `meme-${hash}`;
  }
  if (!usedIds.has(base) && isValidMemeId(base)) {
    return base;
  }
  const trimmedBase = base.slice(0, 54).replace(/[-_]+$/, "") || "meme";
  for (let i = 2; i < 10000; i++) {
    const candidate = `${trimmedBase}-${i}`;
    if (!usedIds.has(candidate) && isValidMemeId(candidate)) {
      return candidate;
    }
  }
  const fallback = `meme-${crypto.randomBytes(6).toString("hex")}`;
  return fallback;
}

function getRealMemesDirIfExists(memesDir) {
  const resolved = path.resolve(memesDir);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return null;
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

function resolveContainedFile(realMemesDir, relFile) {
  if (typeof relFile !== "string" || !relFile || relFile.includes("\0")) return null;
  // Require relative path inside memesDir with no absolute prefix or traversal
  if (path.isAbsolute(relFile) || relFile.includes("\\")) return null;
  const candidate = path.resolve(realMemesDir, relFile);
  if (candidate !== realMemesDir && !candidate.startsWith(`${realMemesDir}${path.sep}`)) {
    return null;
  }
  if (candidate === realMemesDir) return null;
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realFile.startsWith(`${realMemesDir}${path.sep}`)) {
    return null;
  }
  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const ext = path.extname(realFile).toLowerCase();
  const mimeType = EXT_TO_MIME.get(ext);
  if (!mimeType) return null;
  return { filePath: candidate, realFile, stat, mimeType };
}

function readRawManifest(realMemesDir) {
  const manifestPath = path.join(realMemesDir, MANIFEST_FILENAME);
  let text;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch {
    return { version: 1, memes: [], exists: false };
  }
  try {
    const parsed = JSON.parse(text);
    const memes = Array.isArray(parsed?.memes) ? parsed.memes : [];
    return { version: 1, memes, exists: true };
  } catch {
    return { version: 1, memes: [], exists: true };
  }
}

function writeManifestAtomic(realMemesDir, entries) {
  const manifestPath = path.join(realMemesDir, MANIFEST_FILENAME);
  const payload = {
    version: 1,
    memes: entries.map((m) => ({
      id: m.id,
      file: m.file,
      title: m.title,
      category: m.category,
      tags: Array.isArray(m.tags) ? m.tags : [],
      createdAt: m.createdAt,
    })),
  };
  const tmpPath = path.join(
    realMemesDir,
    `.manifest.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, manifestPath);
}

function scanMemes(realMemesDir) {
  const rawManifest = readRawManifest(realMemesDir);
  const results = [];
  const usedIds = new Set();
  const seenRealFiles = new Set();

  for (const item of rawManifest.memes) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const file = typeof item.file === "string" ? item.file.trim() : "";
    if (!isValidMemeId(id) || usedIds.has(id)) continue;
    const resolved = resolveContainedFile(realMemesDir, file);
    if (!resolved) continue;

    usedIds.add(id);
    seenRealFiles.add(resolved.realFile);
    const stem = filenameStem(file);
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : stem || id;
    const createdAt =
      typeof item.createdAt === "string" && item.createdAt.trim()
        ? item.createdAt.trim()
        : new Date(resolved.stat.mtimeMs).toISOString();
    results.push({
      id,
      file,
      title,
      category: normalizeCategory(item.category),
      tags: normalizeTags(item.tags),
      createdAt,
      _realFile: resolved.realFile,
      _filePath: resolved.filePath,
      _stat: resolved.stat,
      _mimeType: resolved.mimeType,
      _fromManifest: true,
    });
  }

  // Auto-discover image files in memesDir not yet listed in manifest.json.
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(realMemesDir, { withFileTypes: true });
  } catch {
    dirEntries = [];
  }
  const names = dirEntries.map((d) => d.name).sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    if (!name || name.startsWith(".") || name === MANIFEST_FILENAME) continue;
    const ext = path.extname(name).toLowerCase();
    if (!EXT_TO_MIME.has(ext)) continue;
    const resolved = resolveContainedFile(realMemesDir, name);
    if (!resolved) continue;
    if (seenRealFiles.has(resolved.realFile)) continue;

    const stem = filenameStem(name);
    const id = allocateUniqueSlug(stem, usedIds, name);
    usedIds.add(id);
    seenRealFiles.add(resolved.realFile);
    results.push({
      id,
      file: name,
      title: stem || id,
      category: DEFAULT_CATEGORY,
      tags: [],
      createdAt: new Date(resolved.stat.mtimeMs).toISOString(),
      _realFile: resolved.realFile,
      _filePath: resolved.filePath,
      _stat: resolved.stat,
      _mimeType: resolved.mimeType,
      _fromManifest: false,
    });
  }

  return { results, rawManifest };
}

function toPublicMeme(entry) {
  return {
    id: entry.id,
    file: entry.file,
    title: entry.title,
    category: entry.category,
    tags: [...entry.tags],
    createdAt: entry.createdAt,
  };
}

export function listMemes(memesDir) {
  const realMemesDir = getRealMemesDirIfExists(memesDir);
  if (!realMemesDir) return [];
  const { results } = scanMemes(realMemesDir);
  return results.map(toPublicMeme);
}

export function getMemeImage(memesDir, id) {
  if (!isValidMemeId(id)) return null;
  const realMemesDir = getRealMemesDirIfExists(memesDir);
  if (!realMemesDir) return null;
  const { results } = scanMemes(realMemesDir);
  const found = results.find((m) => m.id === id);
  if (!found) return null;
  const etag = `W/"${found._stat.size}-${Math.trunc(found._stat.mtimeMs)}"`;
  return {
    id: found.id,
    filePath: found._realFile,
    mimeType: found._mimeType,
    size: found._stat.size,
    mtimeMs: found._stat.mtimeMs,
    etag,
  };
}

export function saveMeme(memesDir, input = {}) {
  if (!input || typeof input !== "object") {
    throw httpError(400, "缺少表情包上传数据。");
  }

  let rawBase64 = typeof input.dataBase64 === "string" ? input.dataBase64.trim() : "";
  let dataUrlMime = "";
  const dataUrlMatch = rawBase64.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    dataUrlMime = normalizeDeclaredMime(dataUrlMatch[1]);
    rawBase64 = dataUrlMatch[2].trim();
  }
  if (!rawBase64) {
    throw httpError(400, "缺少图片数据 (dataBase64)。");
  }

  const declaredMime = normalizeDeclaredMime(input.mimeType) || dataUrlMime;
  if (declaredMime && !MIME_TO_EXT.has(declaredMime)) {
    throw httpError(400, `不支持的图片格式：${declaredMime}，仅支持 PNG/JPEG/WebP/GIF。`);
  }

  const cleanBase64 = rawBase64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64) || cleanBase64.length % 4 === 1) {
    throw httpError(400, "图片 Base64 编码格式无效。");
  }
  const bytes = Buffer.from(cleanBase64, "base64");
  if (!bytes.length) {
    throw httpError(400, "图片数据为空。");
  }
  if (bytes.length > MAX_MEME_BYTES) {
    throw httpError(413, `图片体积超过限制（最大 ${Math.round(MAX_MEME_BYTES / (1024 * 1024))}MB）。`);
  }

  const sniffedMime = sniffAllowedImageMime(bytes);
  if (!sniffedMime || !MIME_TO_EXT.has(sniffedMime)) {
    throw httpError(400, "无法识别为有效的 PNG/JPEG/WebP/GIF 图片。");
  }
  const ext = MIME_TO_EXT.get(sniffedMime);

  const resolvedDir = path.resolve(memesDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const realMemesDir = fs.realpathSync(resolvedDir);

  const { results } = scanMemes(realMemesDir);
  const usedIds = new Set(results.map((m) => m.id));
  const usedFiles = new Set(results.map((m) => m.file.toLowerCase()));

  const explicitId = typeof input.id === "string" ? input.id.trim() : "";
  let id;
  if (explicitId) {
    if (!isValidMemeId(explicitId)) {
      throw httpError(400, "表情包 ID 仅允许小写字母、数字、连字符和下划线，且需以字母或数字开头（1-64 字符）。");
    }
    if (usedIds.has(explicitId)) {
      throw httpError(409, `表情包 ID "${explicitId}" 已存在。`);
    }
    id = explicitId;
  } else {
    const stem = filenameStem(input.filename || "");
    const seed = (typeof input.title === "string" && input.title.trim()) || stem;
    id = allocateUniqueSlug(seed, usedIds);
    while (usedFiles.has(`${id}${ext}`.toLowerCase()) || fs.existsSync(path.join(realMemesDir, `${id}${ext}`))) {
      usedIds.add(id);
      id = allocateUniqueSlug(seed, usedIds);
    }
  }

  let filename = `${id}${ext}`;
  if (fs.existsSync(path.join(realMemesDir, filename))) {
    filename = `${id}-${crypto.randomBytes(3).toString("hex")}${ext}`;
  }
  const targetPath = path.resolve(realMemesDir, filename);
  if (!targetPath.startsWith(`${realMemesDir}${path.sep}`)) {
    throw httpError(400, "目标文件路径无效。");
  }

  const rawTitle = typeof input.title === "string" ? input.title.trim() : "";
  const fallbackTitle = filenameStem(input.filename || "") || id;
  const title = (rawTitle || fallbackTitle).slice(0, 80);
  const category = normalizeCategory(input.category);
  const tags = normalizeTags(input.tags);
  const createdAt = new Date().toISOString();

  fs.writeFileSync(targetPath, bytes);

  // Preserve valid manifest entries plus the newly uploaded meme.
  const manifestEntries = results.filter((m) => m._fromManifest).map(toPublicMeme);
  const newEntry = { id, file: filename, title, category, tags, createdAt };
  manifestEntries.push(newEntry);
  writeManifestAtomic(realMemesDir, manifestEntries);

  return newEntry;
}

export function updateMeme(memesDir, id, patch = {}) {
  if (!isValidMemeId(id)) {
    throw httpError(400, "非法的表情包 ID。");
  }
  if (!patch || typeof patch !== "object") {
    throw httpError(400, "缺少更新参数。");
  }
  const realMemesDir = getRealMemesDirIfExists(memesDir);
  if (!realMemesDir) {
    throw httpError(404, `未找到表情包 "${id}"。`);
  }
  const { results } = scanMemes(realMemesDir);
  const found = results.find((m) => m.id === id);
  if (!found) {
    throw httpError(404, `未找到表情包 "${id}"。`);
  }

  const nextTitle =
    patch.title !== undefined
      ? (typeof patch.title === "string" && patch.title.trim() ? patch.title.trim().slice(0, 80) : found.title)
      : found.title;
  const nextCategory = patch.category !== undefined ? normalizeCategory(patch.category) : found.category;
  const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : found.tags;

  const updated = {
    id: found.id,
    file: found.file,
    title: nextTitle,
    category: nextCategory,
    tags: nextTags,
    createdAt: found.createdAt,
  };

  const manifestEntries = results.filter((m) => m._fromManifest).map(toPublicMeme);
  const idx = manifestEntries.findIndex((m) => m.id === id);
  if (idx >= 0) {
    manifestEntries[idx] = updated;
  } else {
    manifestEntries.push(updated);
  }
  writeManifestAtomic(realMemesDir, manifestEntries);
  return updated;
}

export function deleteMeme(memesDir, id) {
  if (!isValidMemeId(id)) {
    throw httpError(400, "非法的表情包 ID。");
  }
  const realMemesDir = getRealMemesDirIfExists(memesDir);
  if (!realMemesDir) {
    throw httpError(404, `未找到表情包 "${id}"。`);
  }
  const { results, rawManifest } = scanMemes(realMemesDir);
  const found = results.find((m) => m.id === id);
  if (!found) {
    throw httpError(404, `未找到表情包 "${id}"。`);
  }

  // Strictly enforce file containment before deletion.
  const targetPath = path.resolve(realMemesDir, found.file);
  if (!targetPath.startsWith(`${realMemesDir}${path.sep}`)) {
    throw httpError(400, "表情包文件路径非法。");
  }
  const realTarget = fs.realpathSync(targetPath);
  if (!realTarget.startsWith(`${realMemesDir}${path.sep}`)) {
    throw httpError(400, "表情包文件路径超出允许目录。");
  }

  try {
    fs.unlinkSync(targetPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (rawManifest.exists) {
    const remaining = results
      .filter((m) => m._fromManifest && m.id !== id)
      .map(toPublicMeme);
    writeManifestAtomic(realMemesDir, remaining);
  }

  return { deleted: id };
}
