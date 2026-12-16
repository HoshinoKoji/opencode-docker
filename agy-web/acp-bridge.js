import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const QUOTA_CACHE_TTL_MS = 30_000;
const REWIND_CTX_START = "<!-- agy-web-rewind-context -->";
const REWIND_CTX_END = "<!-- /agy-web-rewind-context -->";
const MEDIA_META_START = "<!-- agy-web-media-meta:";
const MEDIA_META_END = "<!-- /agy-web-media-meta -->";
const REWIND_MEDIA_RE = /<!--\s*agy-web-media:\s*(\[[\s\S]*?\])\s*-->/;
const REWIND_TS_RE = /<!--\s*agy-web-ts:\s*([^\s>]+)\s*-->/;
const MAX_REWIND_CONTEXT_CHARS = 24_000;
const PLAN_TOOL_NAMES = new Set([
  "update_steps",
  "update_plan",
  "todowrite",
  "todo_write",
  "write_todos",
]);

function isPlanToolUpdate(update) {
  const name = String(update?.name || "").trim().toLowerCase();
  if (name && PLAN_TOOL_NAMES.has(name)) return true;
  if (!name && typeof update?.title === "string") {
    return /^(?:run\s+)?(?:update_steps|update_plan|todowrite|todo_write|write_todos)\b/i.test(update.title.trim());
  }
  return false;
}

export function extractPlanEntriesFromToolCall(update) {
  const args = update?.args ?? update?.rawInput;
  if (!args || typeof args !== "object") return null;
  let raw = args.steps ?? args.todos ?? args.entries ?? args.items;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((e) => e && typeof e === "object")
    .map((e) => ({
      content: String(e.title ?? e.content ?? e.text ?? e.label ?? "").trim() || "未命名步骤",
      status: String(e.status || "pending").trim().toLowerCase(),
      ...(e.priority ? { priority: String(e.priority) } : {}),
    }));
}

export function isAskQuestionTool(itemOrUpdate) {
  const name = String(itemOrUpdate?.name || "").trim().toLowerCase();
  if (name === "ask_question") return true;
  if (!name && typeof itemOrUpdate?.title === "string") {
    return /^(?:run\s+)?ask_question\b/i.test(itemOrUpdate.title.trim());
  }
  return false;
}

export function extractAskQuestionPayload(itemOrUpdate) {
  if (!isAskQuestionTool(itemOrUpdate)) return null;
  let args = itemOrUpdate?.args ?? itemOrUpdate?.rawInput;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== "object") return null;
  let rawQuestions = args.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions = [];
  for (const entry of rawQuestions) {
    if (!entry || typeof entry !== "object") continue;
    const question = String(entry.question || "").trim();
    const rawOptions = Array.isArray(entry.options) ? entry.options : [];
    const options = rawOptions
      .map((opt) => String(opt ?? "").trim())
      .filter(Boolean);
    if (!question && options.length === 0) continue;
    questions.push({
      question: question || "请选择一项",
      options,
      isMultiSelect: Boolean(entry.is_multi_select ?? entry.isMultiSelect),
    });
  }
  if (!questions.length) return null;
  return { questions };
}

function extractToolOutput(update) {
  const raw = update?.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.output === "string") return raw.output;
    if (typeof raw.stdout === "string" || typeof raw.stderr === "string") {
      return [raw.stdout, raw.stderr].filter(Boolean).join("\n");
    }
    if (typeof raw.text === "string") return raw.text;
    if (typeof raw.content === "string") return raw.content;
    if (Object.keys(raw).length === 0) return extractText(update?.content);
    return JSON.stringify(raw, null, 2);
  }
  if (raw !== undefined && raw !== null) {
    return JSON.stringify(raw, null, 2);
  }
  return extractText(update?.content);
}

function extractToolExitCode(update, outputText) {
  const raw = update?.rawOutput;
  if (raw && typeof raw === "object") {
    if (typeof raw.exit_code === "number") return raw.exit_code;
    if (typeof raw.exitCode === "number") return raw.exitCode;
  }
  if (typeof outputText === "string") {
    const m = outputText.match(/^Command exited with code (-?\d+)\./m);
    if (m) return Number(m[1]);
  }
  return null;
}

async function runSubcommand(cmd, { cwd, env, timeoutMs = 20_000 } = {}) {
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Ignore kill errors.
        }
      }, timeoutMs)
    : null;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      const err = new Error(`命令执行超时：${cmd[0]}`);
      err.status = 504;
      throw err;
    }
    return { stdout, stderr, exitCode };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeQuotaPayload(raw) {
  const data = raw?.command?.data || raw?.data || raw;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  return {
    description: typeof data?.description === "string" ? data.description : "",
    fetchedAt: new Date().toISOString(),
    groups: groups.map((g) => ({
      name: String(g?.name || "Model Group"),
      description: typeof g?.description === "string" ? g.description : "",
      buckets: (Array.isArray(g?.buckets) ? g.buckets : []).map((b) => {
        const frac = Number(b?.remaining_fraction ?? b?.remainingFraction);
        const clamped = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : null;
        const rawReset = typeof b?.reset_time === "string" ? b.reset_time : (typeof b?.resetTime === "string" ? b.resetTime : "");
        const parsedReset = rawReset ? Date.parse(rawReset) : NaN;
        const resetTime = Number.isFinite(parsedReset) && parsedReset > 0 ? rawReset : null;
        return {
          id: String(b?.id || ""),
          name: String(b?.name || b?.window || "Limit"),
          description: typeof b?.description === "string" ? b.description : "",
          window: String(b?.window || ""),
          remainingFraction: clamped,
          remainingPercent: clamped !== null ? Math.round(clamped * 100) : null,
          resetTime,
        };
      }),
    })),
  };
}

function stripRewindContextWrapper(text) {
  if (typeof text !== "string") return "";
  const trimmed = text.trimStart();
  const start = trimmed.indexOf(REWIND_CTX_START);
  const end = trimmed.indexOf(REWIND_CTX_END);
  if (start === 0 && end > start) {
    return trimmed.slice(end + REWIND_CTX_END.length).replace(/^\s+/, "");
  }
  return text;
}

function extractMediaMetaWrapper(text) {
  if (typeof text !== "string") return { found: false, text: "", displayFiles: [] };
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(MEDIA_META_START)) {
    return { found: false, text, displayFiles: [] };
  }
  const endIdx = trimmed.indexOf(MEDIA_META_END);
  if (endIdx < 0) {
    return { found: false, text, displayFiles: [] };
  }
  const openCloseIdx = trimmed.indexOf("-->", MEDIA_META_START.length);
  let displayFiles = [];
  if (openCloseIdx > MEDIA_META_START.length && openCloseIdx <= endIdx) {
    const rawJson = trimmed.slice(MEDIA_META_START.length, openCloseIdx).trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed?.displayFiles)) {
        displayFiles = parsed.displayFiles.filter(
          (f) => typeof f === "string" && /^[\w.-]+$/.test(f) && !f.includes(".."),
        );
      }
    } catch {
      displayFiles = [];
    }
  }
  const remainder = trimmed.slice(endIdx + MEDIA_META_END.length).replace(/^\s+/, "");
  return { found: true, text: remainder, displayFiles };
}

function stripPromptWrappers(text) {
  const afterRewind = stripRewindContextWrapper(text);
  const meta = extractMediaMetaWrapper(afterRewind);
  const cleaned = meta.found ? meta.text : afterRewind;
  return cleaned === "(见附带图片)" ? "" : cleaned;
}

function buildMediaMetaBlock(displayFiles, storyboards) {
  const safeFiles = displayFiles.filter((f) => typeof f === "string" && /^[\w.-]+$/.test(f) && !f.includes(".."));
  const lines = [`${MEDIA_META_START} ${JSON.stringify({ displayFiles: safeFiles })} -->`];
  for (const sb of storyboards) {
    const durPart = Number.isFinite(sb.durationSec) && sb.durationSec > 0 ? `（约 ${sb.durationSec.toFixed(1)} 秒）` : "";
    const gridPart = sb.cols && sb.rows ? `${sb.cols}×${sb.rows} ` : "";
    lines.push(
      `[动图抽帧说明：第 ${sb.index} 张附带图片原为 ${sb.frameCount} 帧${durPart}的动态 GIF，已按时间顺序从左到右、从上到下均匀抽取 ${sb.sampledCount} 帧拼为 ${gridPart}网格供理解完整动态过程。]`,
    );
  }
  lines.push(MEDIA_META_END);
  return `${lines.join("\n")}\n\n`;
}

export function normalizeMediaMetaMessages(messages, sessionId = "") {
  const validSid = typeof sessionId === "string" && /^[\w-]+$/.test(sessionId);
  return messages.map((item) => {
    if (item?.type !== "user" || typeof item.text !== "string") return item;
    const extracted = extractMediaMetaWrapper(item.text);
    if (!extracted.found) return item;
    const next = {
      ...item,
      text: extracted.text === "(见附带图片)" ? "" : extracted.text,
    };
    if (validSid && extracted.displayFiles.length > 0 && (!Array.isArray(item.images) || item.images.length === 0)) {
      next.images = extracted.displayFiles.map((filename) => ({
        url: `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(filename)}`,
        mimeType: guessImageMime(filename),
        filename,
      }));
    }
    return next;
  });
}

export function expandRewindContextMessages(messages, sessionId = "") {
  const out = [];
  for (const item of messages) {
    if (item?.type !== "user" || typeof item.text !== "string") {
      out.push(item);
      continue;
    }
    const trimmed = item.text.trimStart();
    const start = trimmed.indexOf(REWIND_CTX_START);
    const end = trimmed.indexOf(REWIND_CTX_END);
    if (start !== 0 || end <= start) {
      out.push(item);
      continue;
    }

    const inner = trimmed.slice(start + REWIND_CTX_START.length, end).trim();
    const trailingRaw = trimmed.slice(end + REWIND_CTX_END.length).replace(/^\s+/, "");
    const firstTurnMatch = inner.match(/(?:^|\n)((?:User|Assistant):\n[\s\S]*)$/);
    const turnsBody = firstTurnMatch ? firstTurnMatch[1] : "";
    const blocks = turnsBody ? turnsBody.split(/\n\n---\n\n(?=(?:User|Assistant):\n)/) : [];

    let reconstructedCount = 0;
    for (const block of blocks) {
      let type = null;
      let body = "";
      if (block.startsWith("User:\n")) {
        type = "user";
        body = block.slice("User:\n".length).trim();
      } else if (block.startsWith("Assistant:\n")) {
        type = "assistant";
        body = block.slice("Assistant:\n".length).trim();
      }
      if (!type) continue;

      let reconstructedTs = item.timestamp || new Date().toISOString();
      const tsMatch = body.match(REWIND_TS_RE);
      if (tsMatch) {
        body = body.replace(REWIND_TS_RE, "").trim();
        if (!Number.isNaN(Date.parse(tsMatch[1]))) {
          reconstructedTs = tsMatch[1];
        }
      }

      let images = [];
      if (type === "user") {
        const mediaMatch = body.match(REWIND_MEDIA_RE);
        if (mediaMatch) {
          body = body.replace(REWIND_MEDIA_RE, "").trim();
          try {
            const parsedFiles = JSON.parse(mediaMatch[1]);
            if (Array.isArray(parsedFiles) && sessionId && /^[\w-]+$/.test(sessionId)) {
              const safeFiles = parsedFiles.filter(
                (f) => typeof f === "string" && /^[\w.-]+$/.test(f) && !f.includes(".."),
              );
              if (safeFiles.length) {
                images = safeFiles.map((filename) => ({
                  url: `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(filename)}`,
                  mimeType: guessImageMime(filename),
                  filename,
                }));
                body = body.replace(/^\[附带\s+\d+\s+张图片\]\s*/m, "").trim();
              }
            }
          } catch {
            // Ignore malformed media metadata comment.
          }
        }
      }

      if (!body && images.length === 0) continue;
      out.push({
        id: crypto.randomUUID(),
        type,
        text: body,
        images,
        streaming: false,
        timestamp: reconstructedTs,
      });
      reconstructedCount++;
    }

    if (reconstructedCount > 0) {
      out.push({
        id: crypto.randomUUID(),
        type: "divider",
        text: "已回溯至此 · 后续内容已清除",
        streaming: false,
        timestamp: item.timestamp || new Date().toISOString(),
      });
    }

    out.push({
      ...item,
      text: trailingRaw === "(见附带图片)" ? "" : trailingRaw,
    });
  }
  return out;
}

function buildRewindContext(priorMessages) {
  const turns = [];
  for (const m of priorMessages) {
    const tsTag =
      typeof m.timestamp === "string" && !Number.isNaN(Date.parse(m.timestamp))
        ? `<!-- agy-web-ts: ${m.timestamp} -->`
        : "";
    if (m.type === "user") {
      const parts = [];
      if (tsTag) parts.push(tsTag);
      if (Array.isArray(m.images) && m.images.length) {
        parts.push(`[附带 ${m.images.length} 张图片]`);
        const filenames = m.images
          .map((img) => img?.filename)
          .filter((f) => typeof f === "string" && /^[\w.-]+$/.test(f) && !f.includes(".."));
        if (filenames.length) {
          parts.push(`<!-- agy-web-media: ${JSON.stringify(filenames)} -->`);
        }
      }
      if (m.text?.trim()) parts.push(m.text.trim());
      if (parts.length > (tsTag ? 1 : 0)) turns.push(`User:\n${parts.join("\n")}`);
    } else if (m.type === "assistant" && m.text?.trim()) {
      const body = tsTag ? `${tsTag}\n${m.text.trim()}` : m.text.trim();
      turns.push(`Assistant:\n${body}`);
    }
  }
  if (!turns.length) return "";

  // Keep the most recent turns within budget if history is very long.
  const kept = [];
  let total = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const chunk = turns[i];
    if (total + chunk.length > MAX_REWIND_CONTEXT_CHARS && kept.length > 0) break;
    kept.unshift(chunk);
    total += chunk.length + 2;
  }

  return (
    `${REWIND_CTX_START}\n` +
    `以下是回溯节点之前的对话历史（之后的错误或跑偏轮次已被清除，请仅基于以下历史继续对话）：\n\n` +
    `${kept.join("\n\n---\n\n")}\n` +
    `${REWIND_CTX_END}\n\n`
  );
}

function guessImageMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

function mimeToExt(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return ".jpg";
  if (m === "image/gif") return ".gif";
  if (m === "image/webp") return ".webp";
  if (m === "image/bmp") return ".bmp";
  return ".png";
}

export function detectImageMimeFromBytes(bytes) {
  if (!bytes || bytes.length < 3) return "";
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
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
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
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return "";
}

function resolveImageMimeFromBase64(base64, fallbackMime = "image/png") {
  const safeFallback =
    typeof fallbackMime === "string" && fallbackMime.startsWith("image/") ? fallbackMime : "image/png";
  if (typeof base64 !== "string" || !base64) return safeFallback;
  try {
    const head = Buffer.from(base64.slice(0, 24), "base64");
    return detectImageMimeFromBytes(head) || safeFallback;
  } catch {
    return safeFallback;
  }
}

function resolveMediaFilePath(brainRoot, fallbackSessionId, img) {
  if (!brainRoot || !img) return null;
  const pickExisting = (sid, filename) => {
    const uploaded = path.join(brainRoot, sid, ".user_uploaded", filename);
    if (fs.existsSync(uploaded)) return { filePath: uploaded, filename };
    const webMedia = path.join(brainRoot, sid, ".web_media", filename);
    if (fs.existsSync(webMedia)) return { filePath: webMedia, filename };
    return { filePath: uploaded, filename };
  };
  if (typeof img.url === "string") {
    const match = img.url.match(/^\/api\/sessions\/([^/]+)\/media\/([^/]+)$/);
    if (match) {
      const sid = decodeURIComponent(match[1]);
      const filename = decodeURIComponent(match[2]);
      if (/^[\w-]+$/.test(sid) && /^[\w.-]+$/.test(filename) && !filename.includes("..")) {
        return pickExisting(sid, filename);
      }
    }
  }
  if (
    typeof img.filename === "string" &&
    /^[\w.-]+$/.test(img.filename) &&
    !img.filename.includes("..") &&
    /^[\w-]+$/.test(fallbackSessionId)
  ) {
    return pickExisting(fallbackSessionId, img.filename);
  }
  return null;
}

function copyPriorImagesToSession(priorMessages, brainRoot, sourceSessionId, targetSessionId, readMediaBytes = null) {
  if (!brainRoot || !/^[\w-]+$/.test(targetSessionId)) return priorMessages;
  const destDir = path.join(brainRoot, targetSessionId, ".user_uploaded");
  let dirReady = false;
  let seq = 1;

  return priorMessages.map((msg) => {
    if (msg?.type !== "user" || !Array.isArray(msg.images) || msg.images.length === 0) {
      return msg;
    }
    const copied = [];
    for (const img of msg.images) {
      try {
        let buf = null;
        let origName = img?.filename || "";
        const resolved = resolveMediaFilePath(brainRoot, sourceSessionId, img);
        if (resolved && fs.existsSync(resolved.filePath)) {
          buf = fs.readFileSync(resolved.filePath);
          origName = resolved.filename;
        } else if (typeof readMediaBytes === "function") {
          const fallback = readMediaBytes(sourceSessionId, img);
          if (fallback?.bytes) {
            buf = fallback.bytes;
            origName = fallback.filename || origName;
          }
        }
        if (!buf && typeof img?.data === "string" && img.data.length > 0) {
          buf = Buffer.from(img.data, "base64");
        }
        if (!buf) {
          copied.push(img);
          continue;
        }
        if (!dirReady) {
          fs.mkdirSync(destDir, { recursive: true });
          dirReady = true;
        }
        const safeExt = origName ? path.extname(origName).toLowerCase() : mimeToExt(img?.mimeType);
        const ext = /^\.(jpg|jpeg|png|gif|webp)$/.test(safeExt) ? safeExt : mimeToExt(img?.mimeType);
        const destName = `rewind_${seq++}${ext}`;
        fs.writeFileSync(path.join(destDir, destName), buf);
        copied.push({
          url: `/api/sessions/${encodeURIComponent(targetSessionId)}/media/${encodeURIComponent(destName)}`,
          mimeType: img?.mimeType || guessImageMime(destName),
          filename: destName,
        });
      } catch {
        copied.push(img);
      }
    }
    return { ...msg, images: copied };
  });
}

function parseTranscriptTurns(brainRoot, sessionId) {
  if (!brainRoot || !/^[\w-]+$/.test(sessionId)) return [];
  const transcriptPath = path.join(brainRoot, sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(transcriptPath)) return [];
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }
  const turns = [];
  let currentTurn = null;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const createdAt = typeof entry?.created_at === "string" && !Number.isNaN(Date.parse(entry.created_at))
      ? entry.created_at
      : "";
    if (entry?.type === "USER_INPUT" && typeof entry.content === "string") {
      const reqMatch = entry.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
      const rawText = reqMatch ? reqMatch[1].trim() : "";
      const afterRewind = stripRewindContextWrapper(rawText);
      const mediaMeta = extractMediaMetaWrapper(afterRewind);
      const stripped = mediaMeta.found ? mediaMeta.text : afterRewind;
      const text = stripped === "(见附带图片)" ? "" : stripped;
      const mediaRegex = /\/\.user_uploaded\/([\w.-]+)/g;
      const uploadedFiles = [];
      let m;
      while ((m = mediaRegex.exec(entry.content)) !== null) {
        uploadedFiles.push(m[1]);
      }
      const validDisplayFiles = mediaMeta.displayFiles.filter((f) => {
        const wm = path.join(brainRoot, sessionId, ".web_media", f);
        const uu = path.join(brainRoot, sessionId, ".user_uploaded", f);
        return fs.existsSync(wm) || fs.existsSync(uu);
      });
      const files = validDisplayFiles.length > 0 ? validDisplayFiles : uploadedFiles;
      currentTurn = {
        stepIndex: entry.step_index ?? turns.length,
        createdAt,
        text,
        files,
        thoughts: [],
        tools: [],
        assistants: [],
      };
      turns.push(currentTurn);
    } else if (entry?.type === "PLANNER_RESPONSE" && currentTurn) {
      if (typeof entry.thinking === "string" && entry.thinking.trim()) {
        currentTurn.thoughts.push({
          createdAt,
          prefix: entry.thinking.trim().slice(0, 80),
        });
      }
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          const name = String(tc?.name || "").trim();
          if (name && PLAN_TOOL_NAMES.has(name.toLowerCase())) continue;
          currentTurn.tools.push({ createdAt, name });
        }
      }
      if (typeof entry.content === "string" && entry.content.trim()) {
        currentTurn.assistants.push({
          createdAt,
          prefix: entry.content.trim().slice(0, 80),
        });
      }
    }
  }
  return turns;
}

export function hydrateMessagesWithTranscriptImages(messages, brainRoot, sessionId) {
  const turns = parseTranscriptTurns(brainRoot, sessionId);
  if (!turns.length) return messages;

  const toMediaImages = (files) =>
    files.map((filename) => ({
      url: `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(filename)}`,
      mimeType: guessImageMime(filename),
      filename,
    }));

  // Map transcript turns onto replayed messages in order, inserting synthetic
  // user bubbles for image-only turns that ACP session/load does not emit,
  // and restoring real historical timestamps from transcript entries.
  const out = [...messages];
  // Any transcript turns belong after a reconstructed rewind divider (if present).
  let searchFrom = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]?.type === "divider") {
      searchFrom = i + 1;
      break;
    }
  }

  const anchors = [];
  for (const turn of turns) {
    if (turn.text) {
      let foundIdx = -1;
      for (let i = searchFrom; i < out.length; i++) {
        if (out[i].type === "user" && (out[i].text || "").trim() === turn.text) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx >= 0) {
        const patch = {};
        if (turn.files.length && (!out[foundIdx].images || out[foundIdx].images.length === 0)) {
          patch.images = toMediaImages(turn.files);
        }
        if (turn.createdAt) {
          patch.timestamp = turn.createdAt;
        }
        if (Object.keys(patch).length) {
          out[foundIdx] = { ...out[foundIdx], ...patch };
        }
        anchors.push({ turn, userIdx: foundIdx });
        searchFrom = foundIdx + 1;
      }
    } else if (turn.files.length > 0) {
      let existingImageOnlyIdx = -1;
      for (let i = searchFrom; i < out.length; i++) {
        if (out[i].type === "user") {
          const isEmptyText = !(out[i].text || "").trim();
          const msgFiles = Array.isArray(out[i].images)
            ? out[i].images.map((img) => img?.filename).filter(Boolean)
            : [];
          const sameFiles =
            msgFiles.length === turn.files.length && msgFiles.every((f, idx) => f === turn.files[idx]);
          if (isEmptyText && sameFiles) {
            existingImageOnlyIdx = i;
          }
          break;
        }
      }
      if (existingImageOnlyIdx >= 0) {
        if (turn.createdAt) {
          out[existingImageOnlyIdx] = { ...out[existingImageOnlyIdx], timestamp: turn.createdAt };
        }
        anchors.push({ turn, userIdx: existingImageOnlyIdx });
        searchFrom = existingImageOnlyIdx + 1;
        continue;
      }

      let insertAt = searchFrom;
      if (anchors.length > 0) {
        // Advance past the previous turn's assistant reply before inserting an image-only user bubble.
        const prevTurn = anchors[anchors.length - 1].turn;
        const prevHasPlannerTrace =
          prevTurn.assistants.length > 0 || prevTurn.thoughts.length > 0 || prevTurn.tools.length > 0;
        const expectedAssistants = prevTurn.assistants.length > 0 ? prevTurn.assistants.length : prevHasPlannerTrace ? 0 : 1;

        if (expectedAssistants > 0) {
          let seenAssistants = 0;
          let scan = searchFrom;
          while (scan < out.length) {
            const cur = out[scan];
            if (cur.type === "user") break;
            if (cur.type === "assistant") {
              seenAssistants++;
              scan++;
              if (seenAssistants >= expectedAssistants) break;
              continue;
            }
            scan++;
          }
          if (seenAssistants > 0) {
            insertAt = scan;
          }
        } else {
          // Previous turn had thoughts/tools only (no assistant text); advance past them.
          let leftThoughts = prevTurn.thoughts.length;
          let leftTools = prevTurn.tools.length;
          let scan = searchFrom;
          while (scan < out.length && (leftThoughts > 0 || leftTools > 0)) {
            const cur = out[scan];
            if (cur.type === "user" || cur.type === "assistant") break;
            if (cur.type === "thought" && leftThoughts > 0) {
              leftThoughts--;
              scan++;
            } else if (cur.type === "tool" && leftTools > 0) {
              leftTools--;
              scan++;
            } else {
              break;
            }
          }
          insertAt = scan;
        }
      }
      const synthetic = {
        id: `media-step-${turn.stepIndex}`,
        type: "user",
        text: "",
        images: toMediaImages(turn.files),
        streaming: false,
        timestamp: turn.createdAt || new Date().toISOString(),
      };
      out.splice(insertAt, 0, synthetic);
      anchors.push({ turn, userIdx: insertAt });
      searchFrom = insertAt + 1;
    }
  }

  // Hydrate timestamps for thoughts, tools, and assistant replies within each matched turn.
  for (let a = 0; a < anchors.length; a++) {
    const { turn, userIdx } = anchors[a];
    const endIdx = a + 1 < anchors.length ? anchors[a + 1].userIdx : out.length;
    let thoughtCursor = 0;
    let toolCursor = 0;
    let assistantCursor = 0;

    for (let i = userIdx + 1; i < endIdx; i++) {
      const msg = out[i];
      let matchedTs = "";

      if (msg.type === "thought") {
        const msgPrefix = String(msg.text || "").trim().slice(0, 60);
        let found = -1;
        if (msgPrefix) {
          for (let j = thoughtCursor; j < turn.thoughts.length; j++) {
            if (turn.thoughts[j].prefix && turn.thoughts[j].prefix.startsWith(msgPrefix.slice(0, 40))) {
              found = j;
              break;
            }
          }
        }
        if (found >= 0) {
          matchedTs = turn.thoughts[found].createdAt;
          thoughtCursor = found + 1;
        } else if (thoughtCursor < turn.thoughts.length) {
          matchedTs = turn.thoughts[thoughtCursor].createdAt;
          thoughtCursor++;
        }
      } else if (msg.type === "tool") {
        const msgName = String(msg.name || "");
        let found = -1;
        if (msgName) {
          for (let j = toolCursor; j < turn.tools.length; j++) {
            if (turn.tools[j].name === msgName) {
              found = j;
              break;
            }
          }
        }
        if (found >= 0) {
          matchedTs = turn.tools[found].createdAt;
          toolCursor = found + 1;
        } else if (toolCursor < turn.tools.length) {
          matchedTs = turn.tools[toolCursor].createdAt;
          toolCursor++;
        }
      } else if (msg.type === "assistant") {
        const msgPrefix = String(msg.text || "").trim().slice(0, 60);
        let found = -1;
        if (msgPrefix) {
          for (let j = assistantCursor; j < turn.assistants.length; j++) {
            if (turn.assistants[j].prefix && turn.assistants[j].prefix.startsWith(msgPrefix.slice(0, 40))) {
              found = j;
              break;
            }
          }
        }
        if (found >= 0) {
          matchedTs = turn.assistants[found].createdAt;
          assistantCursor = found + 1;
        } else if (assistantCursor < turn.assistants.length) {
          matchedTs = turn.assistants[assistantCursor].createdAt;
          assistantCursor++;
        }
      }

      const finalTs = matchedTs || turn.createdAt;
      if (finalTs) {
        out[i] = { ...msg, timestamp: finalTs };
      }
    }
  }

  return out;
}

function extractText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractText).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractText(content.content);
  }
  return "";
}

function normalizeImage(content) {
  if (!content || typeof content !== "object") return null;
  if (content.type === "image" && typeof content.data === "string") {
    return {
      mimeType: content.mimeType || "image/png",
      data: content.data,
    };
  }
  return null;
}

function finalizeStreamingItems(messages) {
  for (const item of messages) {
    if (item.streaming) item.streaming = false;
  }
}

export class AcpBridge {
  constructor(options = {}) {
    this.command = options.command || ["agy", "acp"];
    this.quotaCommand = options.quotaCommand || ["agy", "usage", "--json"];
    this.cleanCommand = options.cleanCommand || ["agy", "conversations", "clean", "--yes"];
    this.cwd = options.cwd || process.cwd();
    this.brainRoot = options.brainRoot || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
    this.agent = options.agent || "";
    this.extraArgs = options.extraArgs || [];
    this.env = options.env || process.env;
    this.rpcTimeoutMs = options.rpcTimeoutMs || DEFAULT_RPC_TIMEOUT_MS;

    this.proc = null;
    this.initPromise = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.connected = false;
    this.stopped = false;
    this.nextId = 1;

    this.pending = new Map();
    this.sessions = new Map();
    this.mediaStore = new Map(); // sessionId -> Map<filename, { bytes, mimeType, etag }>
    this.deletedSessions = new Set();
    this.pendingPermissions = new Map();
    this.listeners = new Set();
    this.stderrTail = [];
    this._quotaCache = null;
    this._quotaCachedAt = 0;
    this._quotaPromise = null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Keep bridge healthy if a listener fails.
      }
    }
  }

  buildCommand() {
    const cmd = [...this.command];
    if (this.agent && !cmd.includes("--agent")) {
      cmd.push("--agent", this.agent);
    }
    if (this.extraArgs.length) {
      cmd.push(...this.extraArgs);
    }
    return cmd;
  }

  async ensureStarted() {
    if (this.stopped) throw new Error("ACP bridge has been stopped.");
    if (this.connected && this.proc) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const cmd = this.buildCommand();
      const proc = Bun.spawn(cmd, {
        cwd: this.cwd,
        env: this.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      this.proc = proc;
      this.stderrTail = [];

      this._pumpStdout(proc);
      this._pumpStderr(proc);
      proc.exited.then((code) => this._handleExit(proc, code));

      const result = await this.rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "agy-web", version: "0.1.0" },
      });

      this.agentInfo = result?.agentInfo || { name: "Antigravity ACP", version: "unknown" };
      this.capabilities = result?.agentCapabilities || {};
      this.connected = true;
      this.emit({ type: "bridge_status", connected: true, agentInfo: this.agentInfo });
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  _sendRaw(payload) {
    if (!this.proc?.stdin) throw new Error("ACP process is not running.");
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
    this.proc.stdin.flush();
  }

  rpc(method, params = {}, timeoutMs = this.rpcTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP RPC timeout for ${method}`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        method,
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this._sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this._sendRaw({ jsonrpc: "2.0", method, params });
  }

  async _pumpStdout(proc) {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            continue;
          }
          this._handleMessage(msg);
        }
      }
    } catch {
      // Process closed.
    }
  }

  async _pumpStderr(proc) {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          this.stderrTail.push(line);
          if (this.stderrTail.length > 40) this.stderrTail.shift();
        }
      }
    } catch {
      // Ignore closed stream.
    }
  }

  _handleExit(proc, code) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.connected = false;
    const detail = this.stderrTail.slice(-5).join(" | ");
    const err = new Error(`ACP process exited (${code})${detail ? `: ${detail}` : ""}`);
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
    for (const perm of this.pendingPermissions.values()) {
      this.emit({ type: "permission_resolved", sessionId: perm.sessionId, requestId: perm.requestId, cancelled: true });
    }
    this.pendingPermissions.clear();
    for (const state of this.sessions.values()) {
      state.loaded = false;
      state.running = false;
      state.pendingPermissions = [];
      finalizeStreamingItems(state.messages);
    }
    this.emit({ type: "bridge_status", connected: false, error: err.message });
  }

  _handleMessage(msg) {
    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = new Error(msg.error.message || `ACP error (${msg.error.code})`);
        e.code = msg.error.code;
        e.data = msg.error.data;
        entry.reject(e);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg);
      return;
    }

    if (msg.method === "session/update" && msg.params?.sessionId && msg.params?.update) {
      this._handleSessionUpdate(msg.params.sessionId, msg.params.update);
    }
  }

  _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const params = msg.params || {};
      const sessionId = params.sessionId || "";
      const state = this._getOrCreateSession(sessionId);
      const requestId = crypto.randomUUID();
      const perm = {
        requestId,
        rpcId: msg.id,
        sessionId,
        toolCall: params.toolCall || {},
        options: Array.isArray(params.options) ? params.options : [],
        createdAt: new Date().toISOString(),
      };
      this.pendingPermissions.set(requestId, perm);
      state.pendingPermissions.push(this._publicPermission(perm));
      this.emit({
        type: "permission_request",
        sessionId,
        permission: this._publicPermission(perm),
      });
      this.emit({ type: "sessions_changed" });
      return;
    }

    // Respond cleanly to unsupported server->client requests so ACP never stalls.
    try {
      this._sendRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
    } catch {
      // Ignore if process already closed.
    }
  }

  _publicPermission(perm) {
    return {
      requestId: perm.requestId,
      sessionId: perm.sessionId,
      toolCall: perm.toolCall,
      options: perm.options,
      createdAt: perm.createdAt,
    };
  }

  _getOrCreateSession(sessionId) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        cwd: this.cwd,
        title: "",
        updatedAt: new Date().toISOString(),
        loaded: false,
        replaying: false,
        running: false,
        configOptions: [],
        availableCommands: [],
        usage: null,
        plan: [],
        planToolCallIds: new Set(),
        messages: [],
        toolIndex: new Map(),
        pendingPermissions: [],
        pendingRewindContext: "",
        lastSentUserText: null,
        lastSentUserAt: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  _handleSessionUpdate(sessionId, update) {
    const state = this._getOrCreateSession(sessionId);
    const kind = update.sessionUpdate;
    state.updatedAt = new Date().toISOString();

    let planUpdated = false;
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      state.configOptions = update.configOptions;
    } else if (kind === "current_mode_update" && update.currentModeId) {
      const modeOpt = state.configOptions.find((o) => o.id === "mode");
      if (modeOpt) modeOpt.currentValue = update.currentModeId;
    } else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      state.availableCommands = update.availableCommands;
    } else if (kind === "usage_update") {
      state.usage = {
        used: Number(update.used || 0),
        size: Number(update.size || 0),
      };
    } else if (kind === "session_info_update") {
      if (typeof update.title === "string") {
        state.title = update.title;
        if (!state.replaying) this.emit({ type: "sessions_changed" });
      }
    } else if (kind === "plan") {
      state.plan = Array.isArray(update.entries) ? update.entries : [];
      planUpdated = true;
    } else if (kind === "user_message_chunk") {
      const rawText = extractText(update.content);
      const text = state.replaying ? rawText : stripPromptWrappers(rawText);
      const rawImage = normalizeImage(update.content);
      const image = rawImage ? this._persistInlineMedia(sessionId, rawImage) : null;
      // Avoid duplicating a live prompt we already inserted optimistically.
      const recentlySent =
        !state.replaying &&
        state.lastSentUserText !== null &&
        Date.now() - state.lastSentUserAt < 5000 &&
        text === state.lastSentUserText;
      if (recentlySent) {
        state.lastSentUserText = null;
      } else {
        this._appendTextOrImage(state, "user", text, image);
      }
    } else if (kind === "agent_thought_chunk") {
      const text = extractText(update.content);
      if (text) this._appendTextOrImage(state, "thought", text, null);
    } else if (kind === "agent_message_chunk") {
      const text = extractText(update.content);
      const rawImage = normalizeImage(update.content);
      const image = rawImage ? this._persistInlineMedia(sessionId, rawImage) : null;
      if (text || image) this._appendTextOrImage(state, "assistant", text, image);
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = update.toolCallId || "";
      if (isPlanToolUpdate(update) || (toolCallId && state.planToolCallIds.has(toolCallId))) {
        if (toolCallId) state.planToolCallIds.add(toolCallId);
        const entries = extractPlanEntriesFromToolCall(update);
        if (entries !== null) {
          state.plan = entries;
          planUpdated = true;
        }
        if (update.status === "failed" || update.status === "error") {
          this._upsertToolCall(state, update);
        }
      } else {
        this._upsertToolCall(state, update);
      }
    }

    if (!state.replaying) {
      this.emit({
        type: "session_update",
        sessionId,
        update,
        snapshotDelta: this._buildDelta(state, update, { planUpdated }),
      });
    }
  }

  _appendTextOrImage(state, type, text, image) {
    const last = state.messages[state.messages.length - 1];
    if (last && last.type === type && last.streaming) {
      if (text) last.text += text;
      if (image) {
        last.images = last.images || [];
        last.images.push(image);
      }
      return last;
    }
    finalizeStreamingItems(state.messages);
    const item = {
      id: crypto.randomUUID(),
      type,
      text: text || "",
      images: image ? [image] : [],
      streaming: true,
      timestamp: new Date().toISOString(),
    };
    state.messages.push(item);
    return item;
  }

  _upsertToolCall(state, update) {
    finalizeStreamingItems(state.messages);
    const toolCallId = update.toolCallId || crypto.randomUUID();
    let item = state.toolIndex.get(toolCallId);
    const outputText = extractToolOutput(update);
    const exitCode = extractToolExitCode(update, outputText);

    if (!item) {
      item = {
        id: toolCallId,
        type: "tool",
        toolCallId,
        name: update.name || "",
        title: update.title || update.name || "Tool call",
        kind: update.kind || "other",
        status: update.status || "in_progress",
        args: update.args ?? update.rawInput ?? null,
        output: outputText || "",
        exitCode,
        locations: Array.isArray(update.locations) ? update.locations : [],
        timestamp: new Date().toISOString(),
      };
      state.toolIndex.set(toolCallId, item);
      state.messages.push(item);
    } else {
      if (update.name) item.name = update.name;
      if (update.title) item.title = update.title;
      if (update.kind) item.kind = update.kind;
      if (update.status) item.status = update.status;
      if (update.args !== undefined) item.args = update.args;
      else if (update.rawInput !== undefined) item.args = update.rawInput;
      if (outputText) item.output = outputText;
      if (exitCode !== null) item.exitCode = exitCode;
      if (Array.isArray(update.locations)) item.locations = update.locations;
    }
    const askQuestion = extractAskQuestionPayload(item);
    if (askQuestion) {
      item.askQuestion = askQuestion;
    }
    return item;
  }

  _buildDelta(state, update, { planUpdated = false } = {}) {
    const kind = update.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      const item = state.toolIndex.get(update.toolCallId) || null;
      if (planUpdated) {
        return item ? { plan: state.plan, item } : { plan: state.plan };
      }
      return item ? { item } : {};
    }
    if (
      kind === "agent_message_chunk" ||
      kind === "agent_thought_chunk" ||
      kind === "user_message_chunk"
    ) {
      return { item: state.messages[state.messages.length - 1] || null };
    }
    if (kind === "config_option_update" || kind === "current_mode_update") {
      return { configOptions: state.configOptions };
    }
    if (kind === "usage_update") {
      return { usage: state.usage };
    }
    if (kind === "session_info_update") {
      return { title: state.title };
    }
    if (kind === "available_commands_update") {
      return { availableCommands: state.availableCommands };
    }
    if (kind === "plan") {
      return { plan: state.plan };
    }
    return {};
  }

  _persistInlineMedia(sessionId, image) {
    if (!image || typeof image.data !== "string" || !image.data) return image;
    if (!sessionId || !/^[\w-]+$/.test(sessionId)) return image;

    let bytes;
    try {
      bytes = Buffer.from(image.data, "base64");
    } catch {
      return image;
    }
    if (!bytes || bytes.length === 0) return image;

    const declaredMime =
      typeof image.mimeType === "string" && image.mimeType.startsWith("image/")
        ? image.mimeType
        : "image/png";
    const mimeType = detectImageMimeFromBytes(bytes) || declaredMime;

    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const ext = mimeToExt(mimeType);
    const filename = `web_${hash}${ext}`;
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(filename)}`;

    let writtenToDisk = false;
    if (this.brainRoot) {
      try {
        const mediaDir = path.join(this.brainRoot, sessionId, ".web_media");
        const filePath = path.join(mediaDir, filename);
        if (!fs.existsSync(filePath)) {
          fs.mkdirSync(mediaDir, { recursive: true });
          fs.writeFileSync(filePath, bytes);
        }
        writtenToDisk = true;
      } catch {
        writtenToDisk = false;
      }
    }

    if (!writtenToDisk) {
      let bucket = this.mediaStore.get(sessionId);
      if (!bucket) {
        bucket = new Map();
        this.mediaStore.set(sessionId, bucket);
      }
      bucket.set(filename, {
        bytes,
        mimeType,
        etag: `"${hash}"`,
      });
    }

    return { url, mimeType, filename };
  }

  readSessionMedia(sessionId, filename) {
    if (!/^[\w-]+$/.test(sessionId) || !/^[\w.-]+$/.test(filename) || filename.includes("..")) {
      return null;
    }
    if (this.brainRoot) {
      for (const subdir of [".user_uploaded", ".web_media"]) {
        const filePath = path.join(this.brainRoot, sessionId, subdir, filename);
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile()) {
            return {
              kind: "file",
              filePath,
              filename,
              mimeType: guessImageMime(filename),
              etag: `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`,
            };
          }
        } catch {
          // Try next location.
        }
      }
    }
    const mem = this.mediaStore.get(sessionId)?.get(filename);
    if (mem) {
      return {
        kind: "memory",
        bytes: mem.bytes,
        filename,
        mimeType: mem.mimeType || guessImageMime(filename),
        etag: mem.etag,
      };
    }
    return null;
  }

  _readMediaBytesForImage(fallbackSessionId, img) {
    if (!img) return null;
    let sid = fallbackSessionId;
    let filename = typeof img.filename === "string" ? img.filename : "";
    if (typeof img.url === "string") {
      const m = img.url.match(/^\/api\/sessions\/([^/]+)\/media\/([^/]+)$/);
      if (m) {
        sid = decodeURIComponent(m[1]);
        filename = decodeURIComponent(m[2]);
      }
    }
    if (!sid || !filename) return null;
    const found = this.readSessionMedia(sid, filename);
    if (!found) return null;
    if (found.kind === "memory") {
      return { bytes: found.bytes, filename: found.filename, mimeType: found.mimeType };
    }
    try {
      return { bytes: fs.readFileSync(found.filePath), filename: found.filename, mimeType: found.mimeType };
    } catch {
      return null;
    }
  }

  snapshot(state, { limit = 0 } = {}) {
    const totalMessages = state.messages.length;
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(200, limit) : 0;
    const startIndex = safeLimit > 0 ? Math.max(0, totalMessages - safeLimit) : 0;
    const messages = safeLimit > 0 ? state.messages.slice(startIndex) : state.messages;
    return {
      sessionId: state.sessionId,
      cwd: state.cwd,
      title: state.title || "新对话",
      updatedAt: state.updatedAt,
      running: state.running,
      configOptions: state.configOptions,
      availableCommands: state.availableCommands,
      usage: state.usage,
      plan: state.plan,
      messages,
      totalMessages,
      startIndex,
      hasMore: startIndex > 0,
      pendingPermissions: state.pendingPermissions,
    };
  }

  async getMessagesPage(sessionId, { before = null, limit = 40 } = {}) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    let state = this.sessions.get(sessionId);
    if (!state?.loaded) {
      await this.loadSession(sessionId);
      state = this.sessions.get(sessionId);
    }
    const all = state?.messages || [];
    const totalMessages = all.length;
    const pageSize = Math.max(1, Math.min(200, Number.isInteger(limit) && limit > 0 ? limit : 40));

    let endIndex = totalMessages;
    if (before !== null && before !== undefined && before !== "") {
      if (typeof before === "number" && Number.isFinite(before)) {
        endIndex = Math.max(0, Math.min(totalMessages, Math.trunc(before)));
      } else if (typeof before === "string" && /^\d+$/.test(before.trim())) {
        endIndex = Math.max(0, Math.min(totalMessages, Number(before.trim())));
      } else if (typeof before === "string") {
        const idx = all.findIndex((m) => m.id === before);
        endIndex = idx >= 0 ? idx : 0;
      }
    }

    const startIndex = Math.max(0, endIndex - pageSize);
    return {
      sessionId,
      messages: all.slice(startIndex, endIndex),
      totalMessages,
      startIndex,
      endIndex,
      hasMore: startIndex > 0,
    };
  }

  _assertNotDeleted(sessionId) {
    if (this.deletedSessions.has(sessionId)) {
      const err = new Error("该会话已被删除。");
      err.status = 404;
      throw err;
    }
  }

  async listSessions() {
    await this.ensureStarted();
    const res = await this.rpc("session/list", { cwd: this.cwd });
    const raw = Array.isArray(res?.sessions) ? res.sessions : [];
    const byId = new Map();

    for (const s of raw) {
      if (this.deletedSessions.has(s.sessionId)) continue;
      const cached = this.sessions.get(s.sessionId);
      byId.set(s.sessionId, {
        sessionId: s.sessionId,
        cwd: s.cwd || this.cwd,
        title: (cached?.title || s.title || "未命名对话").trim(),
        updatedAt: cached?.updatedAt && cached.updatedAt > (s.updatedAt || "") ? cached.updatedAt : s.updatedAt || "",
        running: Boolean(cached?.running),
        pendingPermissionsCount: cached?.pendingPermissions?.length || 0,
      });
    }

    for (const [id, cached] of this.sessions.entries()) {
      if (this.deletedSessions.has(id)) continue;
      if (!byId.has(id) && cached.loaded) {
        byId.set(id, {
          sessionId: id,
          cwd: cached.cwd,
          title: (cached.title || "新对话").trim(),
          updatedAt: cached.updatedAt,
          running: cached.running,
          pendingPermissionsCount: cached.pendingPermissions.length,
        });
      }
    }

    return [...byId.values()].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }

  async createSession(cwd = this.cwd) {
    await this.ensureStarted();
    const res = await this.rpc("session/new", { cwd, mcpServers: [] });
    const sessionId = res?.sessionId;
    if (!sessionId) throw new Error("ACP did not return a sessionId.");

    const state = this._getOrCreateSession(sessionId);
    state.cwd = cwd;
    state.loaded = true;
    state.replaying = false;
    state.messages = [];
    state.toolIndex = new Map();
    state.plan = [];
    state.planToolCallIds = new Set();
    if (Array.isArray(res.configOptions)) state.configOptions = res.configOptions;
    this.emit({ type: "sessions_changed" });
    return this.snapshot(state);
  }

  async loadSession(sessionId, { forceReload = false, limit = 0 } = {}) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    const existing = this.sessions.get(sessionId);
    if (existing?.loaded && (!forceReload || existing.running)) {
      return this.snapshot(existing, { limit });
    }

    if (existing?.loaded && forceReload && !existing.running) {
      try {
        await this.rpc("session/close", { sessionId }, 5000);
      } catch {
        // Ignore close errors before reload.
      }
      existing.loaded = false;
    }

    const state = this._getOrCreateSession(sessionId);
    state.messages = [];
    state.toolIndex = new Map();
    state.plan = [];
    state.planToolCallIds = new Set();
    state.replaying = true;

    try {
      const res = await this.rpc("session/load", { sessionId, cwd: state.cwd || this.cwd, mcpServers: [] }, 45_000);
      if (Array.isArray(res?.configOptions)) state.configOptions = res.configOptions;
      state.loaded = true;
    } finally {
      state.replaying = false;
      finalizeStreamingItems(state.messages);
      state.messages = expandRewindContextMessages(state.messages, sessionId);
      state.messages = normalizeMediaMetaMessages(state.messages, sessionId);
      state.messages = hydrateMessagesWithTranscriptImages(state.messages, this.brainRoot, sessionId);
    }

    return this.snapshot(state, { limit });
  }

  async forkSession(sessionId) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    const res = await this.rpc("session/fork", { sessionId, cwd: this.cwd, mcpServers: [] });
    const newId = res?.sessionId;
    if (!newId) throw new Error("ACP fork did not return a sessionId.");
    const snap = await this.loadSession(newId, { forceReload: true });
    this.emit({ type: "sessions_changed" });
    return snap;
  }

  async deleteSession(sessionId) {
    if (typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId)) {
      const err = new Error("非法的会话 ID。");
      err.status = 400;
      throw err;
    }
    await this.ensureStarted();
    const existing = this.sessions.get(sessionId);
    if (existing?.running) {
      const err = new Error("该会话正在生成回复，请先停止后再删除。");
      err.status = 409;
      throw err;
    }

    // Cancel any pending permissions tied to this session and close it in ACP.
    for (const [reqId, perm] of this.pendingPermissions.entries()) {
      if (perm.sessionId === sessionId) {
        this.respondPermission(reqId, { cancelled: true });
      }
    }
    if (existing?.loaded) {
      try {
        await this.rpc("session/close", { sessionId }, 5000);
      } catch {
        // Ignore close errors before cleaning persisted state.
      }
    }
    this.sessions.delete(sessionId);
    this.mediaStore.delete(sessionId);

    const { stdout, stderr, exitCode } = await runSubcommand([...this.cleanCommand, sessionId], {
      cwd: this.cwd,
      env: this.env,
      timeoutMs: 20_000,
    });
    if (exitCode !== 0) {
      const detail = (stderr || stdout || "").trim();
      const notFoundOnDisk = /not found/i.test(detail);
      const dbPath = this.brainRoot
        ? path.join(path.dirname(this.brainRoot), "conversations", `${sessionId}.db`)
        : "";
      const stillOnDisk = Boolean(dbPath && fs.existsSync(dbPath));
      if (!notFoundOnDisk || stillOnDisk) {
        const err = new Error(`删除会话失败${detail ? `：${detail}` : ""}`);
        err.status = 500;
        throw err;
      }
    }

    // `agy acp` retains recently active conversations in its in-memory
    // `session/list` cache even after `session/close` and `agy conversations
    // clean` remove the persisted DB. Track tombstoned IDs in this bridge
    // process so the deleted session disappears immediately and cannot be
    // reloaded as a ghost before ACP restarts.
    this.deletedSessions.add(sessionId);
    if (this.brainRoot) {
      try {
        fs.rmSync(path.join(this.brainRoot, sessionId), { recursive: true, force: true });
      } catch {
        // Ignore best-effort cleanup errors for auxiliary brain files.
      }
    }

    this.emit({ type: "session_deleted", sessionId });
    this.emit({ type: "sessions_changed" });
    return { ok: true, sessionId };
  }

  async getQuota({ force = false } = {}) {
    if (!force && this._quotaCache && Date.now() - this._quotaCachedAt < QUOTA_CACHE_TTL_MS) {
      return this._quotaCache;
    }
    if (!force && this._quotaPromise) return this._quotaPromise;

    const task = (async () => {
      const { stdout, stderr, exitCode } = await runSubcommand(this.quotaCommand, {
        cwd: this.cwd,
        env: this.env,
        timeoutMs: 20_000,
      });
      if (exitCode !== 0) {
        const detail = (stderr || stdout || "").trim();
        const err = new Error(`查询额度失败${detail ? `：${detail}` : ""}`);
        err.status = 502;
        throw err;
      }
      const trimmed = stdout.trim();
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const firstBrace = trimmed.indexOf("{");
        const lastBrace = trimmed.lastIndexOf("}");
        if (firstBrace >= 0 && lastBrace > firstBrace) {
          parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        } else {
          const err = new Error("无法解析额度查询结果。");
          err.status = 502;
          throw err;
        }
      }
      const normalized = normalizeQuotaPayload(parsed);
      this._quotaCache = normalized;
      this._quotaCachedAt = Date.now();
      return normalized;
    })().finally(() => {
      if (this._quotaPromise === task) this._quotaPromise = null;
    });

    this._quotaPromise = task;
    return task;
  }

  async rewindSession(sessionId, messageId) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    const source = this._getOrCreateSession(sessionId);
    if (!source.loaded) await this.loadSession(sessionId);

    const targetIdx = source.messages.findIndex((m) => m.id === messageId && m.type === "user");
    if (targetIdx < 0) {
      const err = new Error("未找到要回溯的用户消息。");
      err.status = 404;
      throw err;
    }

    const targetMsg = source.messages[targetIdx];
    const priorMessages = source.messages.slice(0, targetIdx);
    const sourceConfigs = Array.isArray(source.configOptions) ? source.configOptions : [];
    const targetCwd = source.cwd || this.cwd;

    // Create a clean new ACP session so discarded turns never pollute LLM context.
    const created = await this.createSession(targetCwd);
    const newState = this.sessions.get(created.sessionId);

    // Carry over model, thinking level, and permission mode from the source session.
    for (const srcOpt of sourceConfigs) {
      if (!srcOpt?.id || typeof srcOpt.currentValue !== "string") continue;
      const curOpt = newState.configOptions.find((o) => o.id === srcOpt.id);
      if (curOpt && curOpt.currentValue !== srcOpt.currentValue) {
        try {
          await this.setConfig(newState.sessionId, srcOpt.id, srcOpt.currentValue);
        } catch {
          // Ignore unsupported config option transitions.
        }
      }
    }

    const copiedPriorMessages = copyPriorImagesToSession(
      priorMessages,
      this.brainRoot,
      sessionId,
      newState.sessionId,
      (sid, img) => this._readMediaBytesForImage(sid, img),
    );

    const rewindContext = buildRewindContext(copiedPriorMessages);
    newState.pendingRewindContext = rewindContext;
    newState.title = source.title ? `${source.title} (回溯)` : "回溯对话";

    // Preserve visual prior timeline + a clean divider so the user sees retained context.
    const previewMessages = copiedPriorMessages
      .filter((m) => m.type === "user" || m.type === "assistant" || m.type === "divider")
      .map((m) => ({
        ...m,
        id: crypto.randomUUID(),
        streaming: false,
      }));
    if (previewMessages.length > 0) {
      previewMessages.push({
        id: crypto.randomUUID(),
        type: "divider",
        text: "已回溯至此 · 后续内容已清除，将在下一条消息延续上方上下文",
        timestamp: new Date().toISOString(),
      });
    }
    newState.messages = previewMessages;

    // Prepare draft text & images so the user can edit or resend the rewound turn immediately.
    const draftImages = [];
    for (const img of Array.isArray(targetMsg.images) ? targetMsg.images : []) {
      if (img?.data) {
        draftImages.push({
          mimeType: resolveImageMimeFromBase64(img.data, img.mimeType || "image/png"),
          data: img.data,
          name: img.filename || "image",
        });
      } else {
        const media = this._readMediaBytesForImage(sessionId, img);
        if (media?.bytes) {
          draftImages.push({
            mimeType:
              detectImageMimeFromBytes(media.bytes) || img.mimeType || media.mimeType || guessImageMime(media.filename),
            data: media.bytes.toString("base64"),
            name: media.filename,
          });
        }
      }
    }

    this.emit({ type: "sessions_changed" });
    return {
      snapshot: this.snapshot(newState),
      draft: {
        text: targetMsg.text || "",
        images: draftImages,
      },
    };
  }

  async setConfig(sessionId, configId, value) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    const state = this._getOrCreateSession(sessionId);
    if (!state.loaded) await this.loadSession(sessionId);
    const res = await this.rpc("session/set_config_option", { sessionId, configId, value });
    if (Array.isArray(res?.configOptions)) {
      state.configOptions = res.configOptions;
    }
    this.emit({
      type: "session_update",
      sessionId,
      update: { sessionUpdate: "config_option_update", configOptions: state.configOptions },
      snapshotDelta: { configOptions: state.configOptions },
    });
    return state.configOptions;
  }

  async startPrompt(sessionId, { text = "", images = [] } = {}) {
    this._assertNotDeleted(sessionId);
    await this.ensureStarted();
    const state = this._getOrCreateSession(sessionId);
    if (!state.loaded) await this.loadSession(sessionId);
    if (state.running) {
      const err = new Error("当前会话正在生成回复，请等待完成或先点击停止。");
      err.status = 409;
      throw err;
    }

    const blocks = [];
    const cleanImages = [];
    const displayFiles = [];
    const storyboards = [];
    let imgIdx = 0;
    for (const img of Array.isArray(images) ? images : []) {
      if (img && typeof img.data === "string" && img.data.length > 0) {
        imgIdx++;
        const mimeType = resolveImageMimeFromBase64(img.data, img.mimeType);
        const persisted = this._persistInlineMedia(sessionId, { data: img.data, mimeType });
        cleanImages.push(persisted);
        if (persisted?.filename) {
          displayFiles.push(persisted.filename);
        }
        const mi = img.modelImage;
        if (
          mimeType === "image/gif" &&
          mi &&
          typeof mi.data === "string" &&
          mi.data.length > 0
        ) {
          const modelMime = resolveImageMimeFromBase64(mi.data, mi.mimeType || "image/jpeg");
          blocks.push({ type: "image", data: mi.data, mimeType: modelMime });
          storyboards.push({
            index: imgIdx,
            frameCount: Math.max(2, Math.floor(Number(mi.frameCount) || 2)),
            sampledCount: Math.max(2, Math.floor(Number(mi.sampledCount) || 2)),
            durationSec: Number(mi.durationSec),
            cols: Math.max(1, Math.floor(Number(mi.cols) || 0)),
            rows: Math.max(1, Math.floor(Number(mi.rows) || 0)),
          });
        } else {
          blocks.push({ type: "image", data: img.data, mimeType });
        }
      }
    }
    const cleanText = typeof text === "string" ? text : "";
    const rewindPrefix = state.pendingRewindContext || "";
    const hasGifDisplay = displayFiles.some((f) => /\.gif$/i.test(f));
    const mediaMetaPrefix =
      storyboards.length > 0 || hasGifDisplay ? buildMediaMetaBlock(displayFiles, storyboards) : "";
    const bodyText = cleanText.trim() ? cleanText : rewindPrefix ? "(见附带图片)" : "";
    const promptText = `${rewindPrefix}${mediaMetaPrefix}${bodyText}`;
    if (promptText.trim().length > 0) {
      blocks.push({ type: "text", text: promptText });
    }
    if (blocks.length === 0) {
      const err = new Error("消息内容不能为空。");
      err.status = 400;
      throw err;
    }
    if (rewindPrefix) state.pendingRewindContext = "";

    finalizeStreamingItems(state.messages);
    const userItem = {
      id: crypto.randomUUID(),
      type: "user",
      text: cleanText,
      images: cleanImages,
      streaming: false,
      timestamp: new Date().toISOString(),
    };
    state.messages.push(userItem);
    state.lastSentUserText = cleanText;
    state.lastSentUserAt = Date.now();
    state.running = true;
    state.updatedAt = userItem.timestamp;

    this.emit({ type: "turn_start", sessionId, userItem });
    this.emit({ type: "sessions_changed" });

    // Run prompt without an artificial short timeout; agent turns can legitimately run for minutes.
    this.rpc("session/prompt", { sessionId, prompt: blocks }, 0)
      .then((res) => {
        finalizeStreamingItems(state.messages);
        state.running = false;
        this.emit({
          type: "turn_end",
          sessionId,
          stopReason: res?.stopReason || "end_turn",
          usage: res?.usage || null,
        });
        this.emit({ type: "sessions_changed" });
      })
      .catch((err) => {
        finalizeStreamingItems(state.messages);
        state.running = false;
        const errItem = {
          id: crypto.randomUUID(),
          type: "error",
          text: err?.message || "请求失败",
          timestamp: new Date().toISOString(),
        };
        state.messages.push(errItem);
        this.emit({ type: "turn_error", sessionId, error: errItem });
        this.emit({ type: "turn_end", sessionId, stopReason: "error" });
        this.emit({ type: "sessions_changed" });
      });

    return { ok: true, userItem };
  }

  async cancelPrompt(sessionId) {
    await this.ensureStarted();
    const state = this.sessions.get(sessionId);
    if (!state) return { ok: true };
    // Cancel any pending permissions for this session too.
    for (const [reqId, perm] of this.pendingPermissions.entries()) {
      if (perm.sessionId === sessionId) {
        this.respondPermission(reqId, { cancelled: true });
      }
    }
    this.notify("session/cancel", { sessionId });
    return { ok: true };
  }

  respondPermission(requestId, { optionId, cancelled = false } = {}) {
    const perm = this.pendingPermissions.get(requestId);
    if (!perm) {
      const err = new Error("权限请求不存在或已处理。");
      err.status = 404;
      throw err;
    }
    this.pendingPermissions.delete(requestId);
    const state = this.sessions.get(perm.sessionId);
    if (state) {
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== requestId);
    }
    const outcome = cancelled || !optionId
      ? { outcome: "cancelled" }
      : { outcome: "selected", optionId };
    this._sendRaw({
      jsonrpc: "2.0",
      id: perm.rpcId,
      result: { outcome },
    });
    this.emit({
      type: "permission_resolved",
      sessionId: perm.sessionId,
      requestId,
      optionId: optionId || null,
      cancelled: Boolean(cancelled || !optionId),
    });
    this.emit({ type: "sessions_changed" });
    return { ok: true };
  }

  async stop() {
    this.stopped = true;
    const proc = this.proc;
    this.proc = null;
    this.connected = false;
    if (proc) {
      try {
        proc.kill();
        await proc.exited;
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}
