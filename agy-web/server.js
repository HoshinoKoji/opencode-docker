import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { AcpBridge } from "./acp-bridge.js";
import { listLocalDirectory, openRawLocalFile, readLocalFile } from "./local-files.js";
import { saveUploadedFiles } from "./uploads.js";
import {
  deleteMeme,
  getMemeImage,
  isValidMemeId,
  listMemes,
  resolveMemesDir,
  saveMeme,
  updateMeme,
} from "./memes.js";
import {
  activitySignature,
  readSessionActivity,
  readSubagentDetail,
  readTaskDetail,
} from "./session-activity.js";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 14098;
const COOKIE_NAME = "agy_web_auth";

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }],
  ["/ask-question.js", { file: "ask-question.js", type: "application/javascript; charset=utf-8" }],
  ["/gif-storyboard.js", { file: "gif-storyboard.js", type: "application/javascript; charset=utf-8" }],
  ["/markdown.js", { file: "markdown.js", type: "application/javascript; charset=utf-8" }],
  ["/memes-ui.js", { file: "memes-ui.js", type: "application/javascript; charset=utf-8" }],
  ["/upload-helpers.js", { file: "upload-helpers.js", type: "application/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/manifest.json", { file: "manifest.json", type: "application/manifest+json; charset=utf-8" }],
  ["/icon.svg", { file: "icon.svg", type: "image/svg+xml" }],
]);

const VENDOR_MIME_MAP = new Map([
  [".js", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".woff2", "font/woff2"],
]);

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
};

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(header) {
  const map = new Map();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

function createAuthHelper({ username = "", password = "" }) {
  const enabled = typeof password === "string" && password.length > 0;
  const secret = crypto.randomBytes(32);
  const expectedToken = enabled
    ? crypto.createHmac("sha256", secret).update(`${username}:${password}`).digest("hex")
    : "";

  function checkBasic(req) {
    const auth = req.headers.get("authorization") || "";
    if (!auth.startsWith("Basic ")) return false;
    let decoded;
    try {
      decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
    } catch {
      return false;
    }
    const colon = decoded.indexOf(":");
    if (colon < 0) return false;
    const user = decoded.slice(0, colon);
    const pass = decoded.slice(colon + 1);
    if (username && !safeEqual(user, username)) return false;
    return safeEqual(pass, password);
  }

  function checkCookie(req) {
    const cookies = parseCookies(req.headers.get("cookie"));
    const token = cookies.get(COOKIE_NAME);
    return Boolean(token && safeEqual(token, expectedToken));
  }

  return {
    enabled,
    authorize(req) {
      if (!enabled) return { ok: true, setCookie: null };
      if (checkCookie(req)) return { ok: true, setCookie: null };
      if (checkBasic(req)) {
        return {
          ok: true,
          setCookie: `${COOKIE_NAME}=${expectedToken}; Path=/; HttpOnly; SameSite=Lax`,
        };
      }
      return { ok: false, setCookie: null };
    },
    unauthorizedResponse() {
      return new Response("Authentication required", {
        status: 401,
        headers: {
          ...BASE_HEADERS,
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Basic realm="Agy WebUI", charset="UTF-8"',
        },
      });
    },
  };
}

function jsonResponse(data, { status = 200, setCookie = null } = {}) {
  const headers = {
    ...BASE_HEADERS,
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  };
  if (setCookie) headers["Set-Cookie"] = setCookie;
  return new Response(JSON.stringify(data), { status, headers });
}

function parseLimitParam(raw, max = 200) {
  if (raw === null || raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(max, n);
}

function etagMatches(req, etag) {
  if (!etag) return false;
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  const normalize = (v) => v.trim().replace(/^W\//, "");
  const target = normalize(etag);
  return header
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "*" || normalize(part) === target);
}

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new Error("路径参数编码无效。");
    err.status = 400;
    throw err;
  }
}

async function readJsonBody(req, { maxBytes = 0 } = {}) {
  if (maxBytes > 0) {
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error("请求体超过允许大小限制。");
      err.status = 413;
      throw err;
    }
    const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      const err = new Error("请求体超过允许大小限制。");
      err.status = 413;
      throw err;
    }
    try {
      return JSON.parse(new TextDecoder().decode(buf));
    } catch {
      const err = new Error("请求体不是合法 JSON。");
      err.status = 400;
      throw err;
    }
  }
  try {
    return await req.json();
  } catch {
    const err = new Error("请求体不是合法 JSON。");
    err.status = 400;
    throw err;
  }
}

function detectSystemBootTimeIso() {
  try {
    const stat = fs.statSync("/proc/1");
    if (Number.isFinite(stat?.mtimeMs) && stat.mtimeMs > 0) {
      return new Date(stat.mtimeMs).toISOString();
    }
  } catch {
    // Non-Linux or inaccessible /proc/1; fall back to os.uptime().
  }
  const uptimeSec = os.uptime();
  if (Number.isFinite(uptimeSec) && uptimeSec > 0) {
    return new Date(Date.now() - uptimeSec * 1000).toISOString();
  }
  return "";
}

export function startAgyWeb(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const cwd = path.resolve(options.cwd || process.cwd());
  const memesDir = resolveMemesDir(cwd, options.memesDir || "");
  const uploadsDir = typeof options.uploadsDir === "string" ? options.uploadsDir : "";
  const brainRoot = options.brainRoot || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  const bootTimeIso = typeof options.bootTimeIso === "string" ? options.bootTimeIso : "";
  const extraRoots = Array.isArray(options.extraRoots) ? options.extraRoots : [];
  const restrictToRoots = Boolean(options.restrictToRoots);
  const publicDir = options.publicDir || path.join(import.meta.dir, "public");
  const auth = createAuthHelper({
    username: options.username ?? "",
    password: options.password ?? "",
  });

  const bridge =
    options.bridge ||
    new AcpBridge({
      command: options.acpCommand || ["agy", "acp"],
      quotaCommand: options.quotaCommand,
      cleanCommand: options.cleanCommand,
      cwd,
      brainRoot,
      agent: options.agent || "",
      extraArgs: options.acpArgs || [],
    });

  const sockets = new Set();
  const activityPollMs = Math.max(40, Number(options.activityPollMs) || 1200);
  const activityCache = new Map(); // sessionId -> { sig, activity }
  const recentActivityTouch = new Map(); // sessionId -> timestamp ms
  let activityTimer = null;

  function broadcastToSession(sessionId, event) {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.data?.sessionId !== sessionId) continue;
      try {
        ws.send(payload);
      } catch {
        sockets.delete(ws);
      }
    }
  }

  function subscribedSessionIds() {
    const ids = new Set();
    for (const ws of sockets) {
      if (ws.data?.sessionId) ids.add(ws.data.sessionId);
    }
    return ids;
  }

  function pollSessionActivity(sessionId, { force = false } = {}) {
    if (!sessionId) return null;
    const activity = readSessionActivity(brainRoot, sessionId, { bootTimeIso });
    const sig = activitySignature(activity);
    const prev = activityCache.get(sessionId);
    if (force || !prev || prev.sig !== sig) {
      activityCache.set(sessionId, { sig, activity });
      broadcastToSession(sessionId, { type: "activity_update", sessionId, activity });
    }
    return activity;
  }

  function needsActivityPolling(sessionId) {
    if (bridge.sessions.get(sessionId)?.running) return true;
    const cached = activityCache.get(sessionId);
    if (cached?.activity?.activeCount > 0) return true;
    const touched = recentActivityTouch.get(sessionId) || 0;
    return Date.now() - touched < 6000;
  }

  function syncActivityPolling() {
    const subs = subscribedSessionIds();
    const active = [...subs].filter((sid) => needsActivityPolling(sid));
    if (active.length === 0) {
      if (activityTimer) {
        clearInterval(activityTimer);
        activityTimer = null;
      }
      return;
    }
    if (!activityTimer) {
      activityTimer = setInterval(() => {
        const currentSubs = subscribedSessionIds();
        const stillActive = [...currentSubs].filter((sid) => needsActivityPolling(sid));
        if (stillActive.length === 0) {
          clearInterval(activityTimer);
          activityTimer = null;
          return;
        }
        for (const sid of stillActive) {
          pollSessionActivity(sid);
        }
      }, activityPollMs);
    }
  }

  const unsubscribe = bridge.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      try {
        const subId = ws.data?.sessionId;
        const isGlobal =
          event.type === "sessions_changed" ||
          event.type === "session_deleted" ||
          event.type === "bridge_status" ||
          event.type === "permission_request" ||
          event.type === "permission_resolved";
        if (isGlobal || !event.sessionId || subId === event.sessionId) {
          ws.send(payload);
        }
      } catch {
        sockets.delete(ws);
      }
    }
    if (event.type === "session_deleted" && event.sessionId) {
      activityCache.delete(event.sessionId);
      recentActivityTouch.delete(event.sessionId);
      syncActivityPolling();
      return;
    }
    if (
      event.sessionId &&
      (event.type === "turn_start" ||
        event.type === "turn_end" ||
        event.type === "turn_error" ||
        (event.type === "session_update" &&
          (event.update?.sessionUpdate === "tool_call" ||
            event.update?.sessionUpdate === "tool_call_update")))
    ) {
      recentActivityTouch.set(event.sessionId, Date.now());
      if (subscribedSessionIds().has(event.sessionId)) {
        pollSessionActivity(event.sessionId);
        syncActivityPolling();
      }
    }
  });

  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(req, srv) {
      const authResult = auth.authorize(req);
      if (!authResult.ok) return auth.unauthorizedResponse();

      const url = new URL(req.url);
      const { pathname } = url;

      if (pathname === "/ws") {
        const upgraded = srv.upgrade(req, {
          data: { sessionId: url.searchParams.get("sessionId") || null },
        });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400, headers: BASE_HEADERS });
      }

      if (pathname.startsWith("/api/")) {
        try {
          return await handleApi(
            req,
            url,
            bridge,
            { cwd, brainRoot, memesDir, uploadsDir, extraRoots, restrictToRoots, bootTimeIso },
            authResult.setCookie,
          );
        } catch (err) {
          const status = Number.isInteger(err?.status) ? err.status : 500;
          return jsonResponse({ error: err?.message || "服务内部错误" }, { status, setCookie: authResult.setCookie });
        }
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { ...BASE_HEADERS, Allow: "GET, HEAD" },
        });
      }

      if (pathname.startsWith("/vendor/")) {
        const rel = pathname.slice("/vendor/".length);
        if (!rel || rel.includes("..") || rel.includes("\\") || !/^[\w./-]+$/.test(rel)) {
          return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
        }
        const ext = path.extname(rel).toLowerCase();
        const mime = VENDOR_MIME_MAP.get(ext);
        if (!mime) {
          return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
        }
        const vendorRoot = path.resolve(publicDir, "vendor");
        const target = path.resolve(vendorRoot, rel);
        if (!target.startsWith(`${vendorRoot}${path.sep}`)) {
          return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
        }
        const file = Bun.file(target);
        if (!(await file.exists())) {
          return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
        }
        const headers = {
          ...BASE_HEADERS,
          "Content-Type": mime,
          "Cache-Control": "private, max-age=86400",
        };
        if (authResult.setCookie) headers["Set-Cookie"] = authResult.setCookie;
        return new Response(file, { headers });
      }

      const entry = STATIC_FILES.get(pathname);
      if (!entry) {
        return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
      }
      const file = Bun.file(path.join(publicDir, entry.file));
      if (!(await file.exists())) {
        return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
      }
      const headers = {
        ...BASE_HEADERS,
        "Content-Type": entry.type,
        "Cache-Control": pathname === "/" || pathname === "/index.html" ? "no-cache" : "no-store",
      };
      if (authResult.setCookie) headers["Set-Cookie"] = authResult.setCookie;
      return new Response(file, { headers });
    },
    websocket: {
      idleTimeout: 120,
      open(ws) {
        sockets.add(ws);
        ws.send(
          JSON.stringify({
            type: "bridge_status",
            connected: bridge.connected,
            agentInfo: bridge.agentInfo,
          }),
        );
      },
      message(ws, raw) {
        let msg;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        } catch {
          return;
        }
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          return;
        }
        if (msg.type === "subscribe") {
          ws.data.sessionId = typeof msg.sessionId === "string" ? msg.sessionId : null;
          if (ws.data.sessionId) {
            if (!msg.silent) {
              const state = bridge.sessions.get(ws.data.sessionId);
              if (state?.loaded) {
                const limit = parseLimitParam(msg.limit);
                ws.send(JSON.stringify({ type: "session_snapshot", snapshot: bridge.snapshot(state, { limit }) }));
              }
            }
            const activity = readSessionActivity(brainRoot, ws.data.sessionId, { bootTimeIso });
            activityCache.set(ws.data.sessionId, { sig: activitySignature(activity), activity });
            ws.send(JSON.stringify({ type: "activity_update", sessionId: ws.data.sessionId, activity }));
          }
          syncActivityPolling();
        }
      },
      close(ws) {
        sockets.delete(ws);
        syncActivityPolling();
      },
    },
  });

  return {
    server,
    bridge,
    url: server.url,
    port: server.port,
    async stop(force = true) {
      if (activityTimer) {
        clearInterval(activityTimer);
        activityTimer = null;
      }
      unsubscribe();
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      }
      sockets.clear();
      server.stop(force);
      await bridge.stop();
    },
  };
}

async function handleApi(req, url, bridge, fileContext, setCookie) {
  const {
    cwd: defaultCwd,
    brainRoot,
    memesDir = resolveMemesDir(defaultCwd),
    uploadsDir = "",
    extraRoots = [],
    restrictToRoots = false,
    bootTimeIso = "",
  } = fileContext;
  const { pathname } = url;
  const method = req.method;

  if (pathname === "/api/memes" && method === "GET") {
    const memes = listMemes(memesDir).map((m) => ({
      ...m,
      url: `/api/memes/${encodeURIComponent(m.id)}/image`,
    }));
    return jsonResponse({ memes, dir: memesDir }, { setCookie });
  }

  if (pathname === "/api/memes" && method === "POST") {
    const body = await readJsonBody(req, { maxBytes: 16 * 1024 * 1024 });
    const saved = saveMeme(memesDir, body);
    const meme = {
      ...saved,
      url: `/api/memes/${encodeURIComponent(saved.id)}/image`,
    };
    return jsonResponse({ meme }, { status: 201, setCookie });
  }

  const memeImageMatch = pathname.match(/^\/api\/memes\/([^/]+)\/image$/);
  if (memeImageMatch && (method === "GET" || method === "HEAD")) {
    const id = decodePathSegment(memeImageMatch[1]);
    if (!isValidMemeId(id)) {
      return jsonResponse({ error: "非法的表情包 ID。" }, { status: 400, setCookie });
    }
    const info = getMemeImage(memesDir, id);
    if (!info) {
      return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
    }
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": info.mimeType,
      "Cache-Control": "public, max-age=3600",
      ETag: info.etag,
    };
    if (setCookie) headers["Set-Cookie"] = setCookie;
    if (etagMatches(req, info.etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === "HEAD" ? null : Bun.file(info.filePath), { headers });
  }

  const memeItemMatch = pathname.match(/^\/api\/memes\/([^/]+)$/);
  if (memeItemMatch && method === "PATCH") {
    const id = decodePathSegment(memeItemMatch[1]);
    if (!isValidMemeId(id)) {
      return jsonResponse({ error: "非法的表情包 ID。" }, { status: 400, setCookie });
    }
    const body = await readJsonBody(req);
    const updated = updateMeme(memesDir, id, body);
    const meme = {
      ...updated,
      url: `/api/memes/${encodeURIComponent(updated.id)}/image`,
    };
    return jsonResponse({ meme }, { setCookie });
  }

  if (memeItemMatch && method === "DELETE") {
    const id = decodePathSegment(memeItemMatch[1]);
    if (!isValidMemeId(id)) {
      return jsonResponse({ error: "非法的表情包 ID。" }, { status: 400, setCookie });
    }
    const result = deleteMeme(memesDir, id);
    return jsonResponse(result, { setCookie });
  }

  if (pathname === "/api/files/upload" && method === "POST") {
    let formData;
    try {
      formData = await req.formData();
    } catch {
      const err = new Error("上传请求必须为合法的 multipart/form-data。");
      err.status = 400;
      throw err;
    }
    const fileEntries = [];
    for (const [key, value] of formData.entries()) {
      if ((key === "file" || key === "files") && value && typeof value === "object" && typeof value.arrayBuffer === "function") {
        fileEntries.push(value);
      }
    }
    const cwdField = formData.get("cwd");
    const requestedCwd =
      typeof cwdField === "string" && cwdField.trim()
        ? cwdField.trim()
        : (url.searchParams.get("cwd") || "");
    const result = await saveUploadedFiles(fileEntries, {
      defaultCwd,
      requestedCwd,
      uploadsDir,
      extraRoots,
      restrictToRoots,
    });
    return jsonResponse(result, { status: 201, setCookie });
  }

  if (pathname === "/api/files/list" && method === "GET") {
    const rawPath = url.searchParams.get("path") || "";
    const basePath = url.searchParams.get("base") || "";
    const showHidden = url.searchParams.get("showHidden") === "1" || url.searchParams.get("showHidden") === "true";
    const listing = await listLocalDirectory(rawPath, {
      cwd: defaultCwd,
      brainRoot,
      extraRoots,
      basePath,
      showHidden,
      restrictToRoots,
    });
    return jsonResponse(listing, { setCookie });
  }

  if (pathname === "/api/files/read" && method === "GET") {
    const rawPath = url.searchParams.get("path") || "";
    const basePath = url.searchParams.get("base") || "";
    if (!rawPath.trim()) {
      const err = new Error("缺少 path 参数。");
      err.status = 400;
      throw err;
    }
    const payload = await readLocalFile(rawPath, {
      cwd: defaultCwd,
      brainRoot,
      extraRoots,
      basePath,
      restrictToRoots,
    });
    return jsonResponse(payload, { setCookie });
  }

  if (pathname === "/api/files/raw" && (method === "GET" || method === "HEAD")) {
    const rawPath = url.searchParams.get("path") || "";
    const basePath = url.searchParams.get("base") || "";
    const download = url.searchParams.get("download") === "1";
    if (!rawPath.trim()) {
      const err = new Error("缺少 path 参数。");
      err.status = 400;
      throw err;
    }
    const info = await openRawLocalFile(rawPath, {
      cwd: defaultCwd,
      brainRoot,
      extraRoots,
      basePath,
      restrictToRoots,
    });
    let etag = "";
    try {
      const stat = fs.statSync(info.realPath);
      etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
    } catch {
      etag = "";
    }
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": info.mimeType,
      "Cache-Control": "private, no-cache",
    };
    if (etag) headers["ETag"] = etag;
    if (info.sandboxInline) {
      headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
    }
    if (download) {
      const asciiFallback = info.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      headers["Content-Disposition"] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(info.name)}`;
    }
    if (setCookie) headers["Set-Cookie"] = setCookie;
    if (!download && etag && etagMatches(req, etag)) {
      return new Response(null, { status: 304, headers });
    }
    const file = Bun.file(info.realPath);
    return new Response(file, { headers });
  }

  const mediaMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/media\/([^/]+)$/);
  if (mediaMatch && (method === "GET" || method === "HEAD")) {
    const sessionId = decodeURIComponent(mediaMatch[1]);
    const filename = decodeURIComponent(mediaMatch[2]);
    const media = bridge.readSessionMedia(sessionId, filename);
    if (!media) {
      return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
    }
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": media.mimeType,
      "Cache-Control": "private, max-age=86400",
    };
    if (media.etag) headers["ETag"] = media.etag;
    if (setCookie) headers["Set-Cookie"] = setCookie;
    if (media.etag && etagMatches(req, media.etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (media.kind === "memory") {
      return new Response(method === "HEAD" ? null : media.bytes, { headers });
    }
    return new Response(Bun.file(media.filePath), { headers });
  }

  if (pathname === "/api/health" && method === "GET") {
    return jsonResponse(
      {
        ok: true,
        connected: bridge.connected,
        agentInfo: bridge.agentInfo,
        cwd: defaultCwd,
      },
      { setCookie },
    );
  }

  if (pathname === "/api/quota" && method === "GET") {
    const force = url.searchParams.get("refresh") === "1";
    const quota = await bridge.getQuota({ force });
    return jsonResponse({ quota }, { setCookie });
  }

  if (pathname === "/api/sessions" && method === "GET") {
    const sessions = await bridge.listSessions();
    return jsonResponse({ sessions, agentInfo: bridge.agentInfo, cwd: defaultCwd }, { setCookie });
  }

  if (pathname === "/api/sessions" && method === "POST") {
    let body = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }
    const targetCwd = typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : defaultCwd;
    const snapshot = await bridge.createSession(targetCwd);
    return jsonResponse({ snapshot }, { status: 201, setCookie });
  }

  const taskDetailMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/([^/]+)$/);
  if (taskDetailMatch && method === "GET") {
    const sessionId = decodeURIComponent(taskDetailMatch[1]);
    const taskId = decodeURIComponent(taskDetailMatch[2]);
    const detail = readTaskDetail(brainRoot, sessionId, taskId, { bootTimeIso });
    return jsonResponse(detail, { setCookie });
  }

  const subagentDetailMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/);
  if (subagentDetailMatch && method === "GET") {
    const sessionId = decodeURIComponent(subagentDetailMatch[1]);
    const subagentId = decodeURIComponent(subagentDetailMatch[2]);
    const detail = readSubagentDetail(brainRoot, sessionId, subagentId, { bootTimeIso });
    return jsonResponse(detail, { setCookie });
  }

  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(fork|rewind|config|prompt|cancel|activity|messages))?$/);
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const action = sessionMatch[2] || "";

    if (!action && method === "GET") {
      const forceReload = url.searchParams.get("reload") === "1";
      const limit = parseLimitParam(url.searchParams.get("limit"));
      const snapshot = await bridge.loadSession(sessionId, { forceReload, limit });
      const activity = readSessionActivity(brainRoot, sessionId, { bootTimeIso });
      return jsonResponse({ snapshot, activity }, { setCookie });
    }
    if (action === "messages" && method === "GET") {
      const before = url.searchParams.get("before");
      const limit = parseLimitParam(url.searchParams.get("limit")) || 40;
      const page = await bridge.getMessagesPage(sessionId, { before, limit });
      return jsonResponse(page, { setCookie });
    }
    if (action === "activity" && method === "GET") {
      const activity = readSessionActivity(brainRoot, sessionId, { bootTimeIso });
      return jsonResponse({ activity }, { setCookie });
    }
    if (!action && method === "DELETE") {
      const result = await bridge.deleteSession(sessionId);
      return jsonResponse(result, { setCookie });
    }
    if (action === "fork" && method === "POST") {
      const snapshot = await bridge.forkSession(sessionId);
      return jsonResponse({ snapshot }, { status: 201, setCookie });
    }
    if (action === "rewind" && method === "POST") {
      const body = await readJsonBody(req);
      if (typeof body?.messageId !== "string" || !body.messageId.trim()) {
        const err = new Error("缺少要回溯的 messageId。");
        err.status = 400;
        throw err;
      }
      const result = await bridge.rewindSession(sessionId, body.messageId.trim());
      return jsonResponse(result, { status: 201, setCookie });
    }
    if (action === "config" && method === "POST") {
      const body = await readJsonBody(req);
      if (typeof body?.configId !== "string" || typeof body?.value !== "string") {
        const err = new Error("configId 和 value 必须为字符串。");
        err.status = 400;
        throw err;
      }
      const configOptions = await bridge.setConfig(sessionId, body.configId, body.value);
      return jsonResponse({ configOptions }, { setCookie });
    }
    if (action === "prompt" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await bridge.startPrompt(sessionId, {
        text: body?.text || "",
        images: Array.isArray(body?.images) ? body.images : [],
      });
      return jsonResponse(result, { status: 202, setCookie });
    }
    if (action === "cancel" && method === "POST") {
      const result = await bridge.cancelPrompt(sessionId);
      return jsonResponse(result, { setCookie });
    }
  }

  const permMatch = pathname.match(/^\/api\/permissions\/([^/]+)$/);
  if (permMatch && method === "POST") {
    const requestId = decodeURIComponent(permMatch[1]);
    const body = await readJsonBody(req);
    const result = bridge.respondPermission(requestId, {
      optionId: typeof body?.optionId === "string" ? body.optionId : undefined,
      cancelled: Boolean(body?.cancelled),
    });
    return jsonResponse(result, { setCookie });
  }

  return jsonResponse({ error: "Not Found" }, { status: 404, setCookie });
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      host: { type: "string" },
      port: { type: "string" },
      cwd: { type: "string" },
      "memes-dir": { type: "string" },
      "uploads-dir": { type: "string" },
      agent: { type: "string" },
      username: { type: "string" },
      password: { type: "string" },
      "no-auth": { type: "boolean", default: false },
      "restrict-files": { type: "boolean", default: false },
    },
  });

  const host = values.host ?? process.env.AGY_WEB_HOST ?? process.env.OPENCODE_BIND_ADDRESS ?? DEFAULT_HOST;
  const port = Number(values.port ?? process.env.AGY_WEB_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  const cwd = values.cwd ?? process.env.AGY_WEB_CWD ?? process.env.OPENCODE_WORKING_DIR ?? process.cwd();
  const memesDir = resolveMemesDir(cwd, values["memes-dir"] ?? process.env.AGY_WEB_MEMES_DIR ?? "");
  const uploadsDir = values["uploads-dir"] ?? process.env.AGY_WEB_UPLOADS_DIR ?? "";
  const agent = values.agent ?? process.env.AGY_WEB_AGENT ?? "";
  const username = values.username ?? process.env.AGY_WEB_USERNAME ?? process.env.OPENCODE_SERVER_USERNAME ?? "";
  const password = values["no-auth"]
    ? ""
    : (values.password ?? process.env.AGY_WEB_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD ?? "");
  const restrictEnv = (process.env.AGY_WEB_RESTRICT_FILES || "").trim().toLowerCase();
  const restrictToRoots = Boolean(values["restrict-files"] || restrictEnv === "1" || restrictEnv === "true");

  const bootTimeIso = detectSystemBootTimeIso();
  const instance = startAgyWeb({ host, port, cwd, memesDir, uploadsDir, agent, username, password, restrictToRoots, bootTimeIso });
  const authLabel = password ? "Basic Auth enabled" : "no auth";
  console.log(`Agy WebUI listening on http://${host}:${instance.port} (cwd=${cwd}, ${authLabel})`);

  // Eagerly warm up the ACP bridge so the first page open is instant.
  instance.bridge.ensureStarted().catch((err) => {
    console.error(`Agy ACP initial warmup failed (will retry on request): ${err.message}`);
  });

  const shutdown = async () => {
    await instance.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
