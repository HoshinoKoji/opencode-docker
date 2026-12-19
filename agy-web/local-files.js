import { access, constants as fsConstants, open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_TEXT_BYTES = 512 * 1024;
export const DEFAULT_MAX_LIST_ENTRIES = 500;

const IMAGE_MIME_MAP = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".avif", "image/avif"],
  [".svg", "image/svg+xml"],
]);

const EXTRA_MIME_MAP = new Map([
  [".pdf", "application/pdf"],
  [".json", "application/json; charset=utf-8"],
  [".jsonc", "application/json; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".markdown", "text/markdown; charset=utf-8"],
  [".tex", "text/x-tex; charset=utf-8"],
  [".sty", "text/x-tex; charset=utf-8"],
  [".cls", "text/x-tex; charset=utf-8"],
  [".bib", "text/plain; charset=utf-8"],
  [".typ", "text/plain; charset=utf-8"],
  [".wiki", "text/plain; charset=utf-8"],
  [".org", "text/plain; charset=utf-8"],
  [".rst", "text/plain; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".tsv", "text/tab-separated-values; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".cjs", "text/javascript; charset=utf-8"],
  [".ts", "text/plain; charset=utf-8"],
  [".tsx", "text/plain; charset=utf-8"],
  [".jsx", "text/plain; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
  [".yaml", "text/yaml; charset=utf-8"],
  [".yml", "text/yaml; charset=utf-8"],
  [".toml", "text/plain; charset=utf-8"],
  [".py", "text/x-python; charset=utf-8"],
  [".sh", "text/x-shellscript; charset=utf-8"],
  [".rs", "text/plain; charset=utf-8"],
  [".r", "text/plain; charset=utf-8"],
  [".sql", "text/plain; charset=utf-8"],
]);

const LANGUAGE_MAP = new Map([
  [".js", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".jsx", "javascript"],
  [".ts", "typescript"],
  [".tsx", "typescript"],
  [".json", "json"],
  [".jsonc", "json"],
  [".jsonl", "json"],
  [".md", "markdown"],
  [".markdown", "markdown"],
  [".mdx", "markdown"],
  [".tex", "latex"],
  [".sty", "latex"],
  [".cls", "latex"],
  [".bib", "latex"],
  [".typ", "text"],
  [".wiki", "text"],
  [".org", "text"],
  [".rst", "text"],
  [".py", "python"],
  [".pyi", "python"],
  [".sh", "bash"],
  [".bash", "bash"],
  [".zsh", "bash"],
  [".fish", "bash"],
  [".yaml", "yaml"],
  [".yml", "yaml"],
  [".toml", "toml"],
  [".ini", "ini"],
  [".conf", "ini"],
  [".env", "ini"],
  [".css", "css"],
  [".scss", "css"],
  [".less", "css"],
  [".html", "html"],
  [".htm", "html"],
  [".xml", "xml"],
  [".svg", "xml"],
  [".rs", "rust"],
  [".go", "go"],
  [".c", "c"],
  [".h", "c"],
  [".cc", "cpp"],
  [".cpp", "cpp"],
  [".hpp", "cpp"],
  [".java", "java"],
  [".sql", "sql"],
  [".r", "r"],
  [".rmd", "markdown"],
  [".qmd", "markdown"],
  [".dockerfile", "dockerfile"],
]);

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function detectLanguage(filename) {
  const base = path.basename(String(filename || "")).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  if (base === ".gitignore" || base === ".dockerignore" || base === ".env" || base.startsWith(".env.")) {
    return "ini";
  }
  const ext = path.extname(base);
  return LANGUAGE_MAP.get(ext) || "text";
}

export function detectMimeType(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return IMAGE_MIME_MAP.get(ext) || EXTRA_MIME_MAP.get(ext) || "application/octet-stream";
}

export function isMarkdownFile(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return ext === ".md" || ext === ".markdown" || ext === ".mdx";
}

export function isImageFile(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return IMAGE_MIME_MAP.has(ext);
}

export function isWithinDir(targetPath, rootPath) {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedRoot = path.resolve(rootPath);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return normalizedTarget.startsWith(prefix);
}

/**
 * Strip `file://` scheme, hash fragments (`#L10-L20`), and query params,
 * and decode percent-encoded characters safely.
 */
export function normalizeRequestedPath(rawInput, { defaultDir, baseDir } = {}) {
  let raw = typeof rawInput === "string" ? rawInput.trim() : "";
  if (!raw) {
    return path.resolve(defaultDir || process.cwd());
  }
  if (raw.includes("\0")) {
    throw makeHttpError(400, "文件路径包含非法字符。");
  }

  if (/^file:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      raw = decodeURIComponent(parsed.pathname);
    } catch {
      raw = raw.replace(/^file:\/\//i, "").split(/[?#]/)[0];
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // Keep raw if percent-decoding fails.
      }
    }
  } else {
    // Strip optional line fragment if caller passed it raw.
    raw = raw.split("#")[0];
  }

  if (raw.includes("\0")) {
    throw makeHttpError(400, "文件路径包含非法字符。");
  }

  if (raw === "~") {
    return path.resolve(os.homedir());
  }
  if (raw.startsWith("~/")) {
    return path.resolve(os.homedir(), raw.slice(2));
  }
  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  return path.resolve(baseDir || defaultDir || process.cwd(), raw);
}

async function safeRealpath(p) {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

export async function resolveAllowedRoots({ cwd, brainRoot, extraRoots = [], restrictToRoots = false } = {}) {
  const rawDefs = [];
  if (cwd) {
    rawDefs.push({ id: "workspace", label: "工作区", logicalPath: path.resolve(cwd) });
  }
  if (brainRoot) {
    rawDefs.push({ id: "artifacts", label: "Artifacts", logicalPath: path.resolve(brainRoot) });
  }
  for (let i = 0; i < extraRoots.length; i++) {
    const r = extraRoots[i];
    if (typeof r === "string" && r.trim()) {
      rawDefs.push({ id: `extra_${i}`, label: path.basename(r) || r, logicalPath: path.resolve(r) });
    }
  }
  if (!restrictToRoots) {
    const fsRoot = path.parse(cwd ? path.resolve(cwd) : process.cwd()).root || "/";
    rawDefs.push({ id: "fs", label: fsRoot, logicalPath: fsRoot });
  }

  const seenReal = new Set();
  const roots = [];
  for (const def of rawDefs) {
    const realPath = await safeRealpath(def.logicalPath);
    if (seenReal.has(realPath)) continue;
    seenReal.add(realPath);
    roots.push({
      ...def,
      realPath,
    });
  }
  return roots;
}

function buildBreadcrumbs(root, relPath) {
  const crumbs = [{ name: root.label, path: root.logicalPath }];
  if (!relPath || relPath === ".") return crumbs;
  const parts = relPath.split(path.sep).filter(Boolean);
  let acc = root.logicalPath;
  for (const part of parts) {
    acc = path.join(acc, part);
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

export async function resolveSafeLocalPath(
  rawPath,
  { cwd, brainRoot, extraRoots = [], basePath = "", restrictToRoots = false } = {},
) {
  const roots = await resolveAllowedRoots({ cwd, brainRoot, extraRoots, restrictToRoots });
  if (restrictToRoots && !roots.length) {
    throw makeHttpError(500, "未配置可浏览的工作目录。");
  }

  const defaultDir = cwd || roots[0]?.logicalPath || process.cwd();
  let effectiveBase = defaultDir;
  if (basePath && typeof basePath === "string") {
    try {
      const baseCandidate = normalizeRequestedPath(basePath, { defaultDir: effectiveBase });
      const baseReal = await realpath(baseCandidate);
      if (!restrictToRoots || roots.some((r) => isWithinDir(baseReal, r.realPath))) {
        const baseStat = await stat(baseReal);
        effectiveBase = baseStat.isDirectory() ? baseReal : path.dirname(baseReal);
      }
    } catch {
      // Ignore invalid basePath and fall back to default cwd.
    }
  }

  const candidate = normalizeRequestedPath(rawPath, { defaultDir, baseDir: effectiveBase });

  let targetReal;
  try {
    targetReal = await realpath(candidate);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw makeHttpError(404, "文件或目录不存在。");
    }
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw makeHttpError(403, "没有权限访问该路径。");
    }
    throw makeHttpError(400, err?.message || "无法解析路径。");
  }

  // Prefer the deepest matching root when roots overlap.
  let matched = roots
    .filter((r) => isWithinDir(targetReal, r.realPath))
    .sort((a, b) => b.realPath.length - a.realPath.length)[0];

  if (!matched) {
    if (restrictToRoots) {
      throw makeHttpError(403, "该路径位于允许浏览的工作区范围之外。");
    }
    const fsRoot = path.parse(targetReal).root || "/";
    matched = { id: "fs", label: fsRoot, logicalPath: fsRoot, realPath: fsRoot };
  }

  const rel = path.relative(matched.realPath, targetReal);
  const logicalPath = rel ? path.join(matched.logicalPath, rel) : matched.logicalPath;
  const relPosix = rel ? rel.split(path.sep).join("/") : "";
  const parentCandidate = path.dirname(logicalPath);
  const atFsRoot = parentCandidate === logicalPath;
  const isRoot = restrictToRoots ? !rel : atFsRoot;
  const parentPath = isRoot ? null : parentCandidate;
  const displayPath = matched.id === "workspace"
    ? (relPosix || path.basename(matched.logicalPath) || "/")
    : matched.id === "fs"
      ? (relPosix ? `/${relPosix}` : matched.label)
      : (relPosix ? `${matched.label}/${relPosix}` : matched.label);

  return {
    realPath: targetReal,
    logicalPath,
    relPath: relPosix,
    displayPath,
    name: !rel ? (path.basename(matched.logicalPath) || matched.label) : path.basename(targetReal),
    root: matched,
    roots,
    isRoot,
    parentPath,
    breadcrumbs: buildBreadcrumbs(matched, rel),
  };
}

function looksBinary(buffer) {
  const checkLen = Math.min(buffer.length, 8192);
  if (checkLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < checkLen; i++) {
    const b = buffer[i];
    if (b === 0) return true;
    // Count non-whitespace ASCII control bytes.
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) {
      suspicious++;
    }
  }
  return suspicious / checkLen > 0.12;
}

export function buildRawFileUrl(logicalPath, { download = false } = {}) {
  const qs = new URLSearchParams({ path: logicalPath });
  if (download) qs.set("download", "1");
  return `/api/files/raw?${qs.toString()}`;
}

export async function listLocalDirectory(rawPath, options = {}) {
  const {
    showHidden = false,
    maxEntries = DEFAULT_MAX_LIST_ENTRIES,
    restrictToRoots = false,
  } = options;
  const resolved = await resolveSafeLocalPath(rawPath, options);
  const dirStat = await stat(resolved.realPath);
  if (!dirStat.isDirectory()) {
    throw makeHttpError(400, "指定路径不是目录。");
  }

  let dirents;
  try {
    dirents = await readdir(resolved.realPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw makeHttpError(403, "没有权限访问该目录。");
    }
    throw err;
  }
  let hiddenCount = 0;
  const items = [];

  for (const dirent of dirents) {
    const isHidden = dirent.name.startsWith(".");
    if (isHidden) hiddenCount++;
    if (isHidden && !showHidden) continue;

    const entryRealCandidate = path.join(resolved.realPath, dirent.name);
    const entryLogical = path.join(resolved.logicalPath, dirent.name);
    const isSymlink = dirent.isSymbolicLink();

    let kind = "file";
    let size = 0;
    let mtime = null;

    try {
      if (isSymlink) {
        const linkTargetReal = await realpath(entryRealCandidate);
        if (restrictToRoots && !resolved.roots.some((r) => isWithinDir(linkTargetReal, r.realPath))) {
          continue;
        }
        const targetStat = await stat(linkTargetReal);
        kind = targetStat.isDirectory() ? "dir" : "file";
        size = targetStat.isDirectory() ? 0 : targetStat.size;
        mtime = targetStat.mtime.toISOString();
      } else {
        const entryStat = await stat(entryRealCandidate);
        kind = entryStat.isDirectory() ? "dir" : "file";
        size = entryStat.isDirectory() ? 0 : entryStat.size;
        mtime = entryStat.mtime.toISOString();
      }
    } catch {
      // Skip unreadable or broken entries gracefully.
      continue;
    }

    items.push({
      name: dirent.name,
      path: entryLogical,
      kind,
      size,
      mtime,
      ext: kind === "file" ? path.extname(dirent.name).toLowerCase() : "",
      hidden: isHidden,
      isSymlink,
    });
  }

  items.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  const totalCount = items.length;
  const truncated = totalCount > maxEntries;
  const entries = truncated ? items.slice(0, maxEntries) : items;

  return {
    path: resolved.logicalPath,
    displayPath: resolved.displayPath,
    name: resolved.name,
    rootId: resolved.root.id,
    rootLabel: resolved.root.label,
    rootPath: resolved.root.logicalPath,
    isRoot: resolved.isRoot,
    parentPath: resolved.parentPath,
    breadcrumbs: resolved.breadcrumbs,
    roots: resolved.roots.map((r) => ({ id: r.id, label: r.label, path: r.logicalPath })),
    showHidden: Boolean(showHidden),
    hiddenCount,
    totalCount,
    truncated,
    entries,
  };
}

export async function readLocalFile(rawPath, options = {}) {
  const { maxTextBytes = DEFAULT_MAX_TEXT_BYTES } = options;
  const resolved = await resolveSafeLocalPath(rawPath, options);
  const fileStat = await stat(resolved.realPath);

  if (fileStat.isDirectory()) {
    return {
      kind: "directory",
      path: resolved.logicalPath,
      displayPath: resolved.displayPath,
      name: resolved.name,
      rootId: resolved.root.id,
      rootLabel: resolved.root.label,
      parentPath: resolved.parentPath,
      breadcrumbs: resolved.breadcrumbs,
    };
  }
  if (!fileStat.isFile()) {
    throw makeHttpError(400, "只能预览普通文件或目录。");
  }

  const ext = path.extname(resolved.name).toLowerCase();
  const mimeType = detectMimeType(resolved.name);
  const rawUrl = buildRawFileUrl(resolved.logicalPath, { download: false });
  const downloadUrl = buildRawFileUrl(resolved.logicalPath, { download: true });
  const basePayload = {
    path: resolved.logicalPath,
    displayPath: resolved.displayPath,
    name: resolved.name,
    ext,
    mimeType,
    size: fileStat.size,
    mtime: fileStat.mtime.toISOString(),
    rootId: resolved.root.id,
    rootLabel: resolved.root.label,
    parentPath: resolved.parentPath,
    breadcrumbs: resolved.breadcrumbs,
    roots: resolved.roots.map((r) => ({ id: r.id, label: r.label, path: r.logicalPath })),
    rawUrl,
    downloadUrl,
  };

  if (ext === ".pdf") {
    return {
      ...basePayload,
      kind: "pdf",
    };
  }

  if (isImageFile(resolved.name) && ext !== ".svg") {
    return {
      ...basePayload,
      kind: "image",
    };
  }

  // Read up to maxTextBytes + 1 bytes to inspect binary vs text and truncation.
  const readLimit = Math.max(1024, maxTextBytes);
  let fh;
  try {
    fh = await open(resolved.realPath, "r");
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw makeHttpError(403, "没有权限读取该文件。");
    }
    throw err;
  }
  let buf;
  try {
    const allocSize = fileStat.size > 0
      ? Math.min(fileStat.size, readLimit + 1)
      : Math.min(64 * 1024, readLimit + 1);
    buf = Buffer.alloc(allocSize);
    let offset = 0;
    while (offset < allocSize) {
      const { bytesRead } = await fh.read(buf, offset, allocSize - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset < buf.length) buf = buf.subarray(0, offset);
  } finally {
    await fh.close();
  }

  if (ext !== ".svg" && looksBinary(buf)) {
    return {
      ...basePayload,
      kind: "binary",
    };
  }

  const truncated = fileStat.size > readLimit || buf.length > readLimit;
  const slice = truncated ? buf.subarray(0, readLimit) : buf;
  const content = slice.toString("utf8");
  const lineCount = content.length === 0 ? 0 : content.replace(/\r\n/g, "\n").split("\n").length;

  return {
    ...basePayload,
    kind: ext === ".svg" ? "svg" : "text",
    language: detectLanguage(resolved.name),
    isMarkdown: isMarkdownFile(resolved.name),
    truncated,
    maxTextBytes: readLimit,
    lineCount,
    content,
  };
}

export async function openRawLocalFile(rawPath, options = {}) {
  const resolved = await resolveSafeLocalPath(rawPath, options);
  const fileStat = await stat(resolved.realPath);
  if (!fileStat.isFile()) {
    throw makeHttpError(400, "只能读取普通文件内容。");
  }
  try {
    await access(resolved.realPath, fsConstants.R_OK);
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw makeHttpError(403, "没有权限读取该文件。");
    }
    throw err;
  }
  const ext = path.extname(resolved.name).toLowerCase();
  const mimeType = detectMimeType(resolved.name);
  const sandboxInline = ext === ".svg" || ext === ".html" || ext === ".htm" || ext === ".xml";
  return {
    realPath: resolved.realPath,
    logicalPath: resolved.logicalPath,
    name: resolved.name,
    size: fileStat.size,
    mimeType,
    sandboxInline,
  };
}
