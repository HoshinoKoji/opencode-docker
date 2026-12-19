import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectImageMimeFromBytes as detectServerImageMime,
  expandRewindContextMessages,
  extractAskQuestionPayload,
  extractPlanEntriesFromToolCall,
  hydrateMessagesWithTranscriptImages,
  normalizeMediaMetaMessages,
} from "../agy-web/acp-bridge.js";
import {
  createAskQuestionDraft,
  extractAskQuestionPayloadFromItem,
  formatAskQuestionAnswer,
  getAskQuestionState,
  isSyntheticAskQuestionEcho,
  parseOptionLabel,
  validateAskQuestionDraft,
} from "../agy-web/public/ask-question.js";
import {
  computeStoryboardGrid,
  decodeGifSampledFrames,
  detectImageMimeFromBytes,
  isGifBytes,
  parseGifMetadata,
  selectKeyframeIndices,
} from "../agy-web/public/gif-storyboard.js";
import {
  LAZY_IMAGE_PLACEHOLDER,
  highlightCodeLines,
  parseLocalFileHref,
  renderMarkdown,
  renderUserMessageParts,
  renderUserTextWithMemes,
} from "../agy-web/public/markdown.js";
import {
  computeImageResizeDimensions,
  extractFileAttachmentsFromText,
  formatFileBytes,
  formatPromptWithUploadedFiles,
  resolveWorkspaceFileInputAccept,
} from "../agy-web/public/upload-helpers.js";
import { sanitizeUploadFilename, saveUploadedFiles } from "../agy-web/uploads.js";
import {
  DEFAULT_CATEGORY,
  MAX_MEME_BYTES,
  deleteMeme,
  getMemeImage,
  isValidMemeId,
  listMemes,
  resolveMemesDir,
  saveMeme,
  updateMeme,
} from "../agy-web/memes.js";
import {
  cleanTerminalLog,
  readSessionActivity,
  readSubagentDetail,
  readTaskDetail,
} from "../agy-web/session-activity.js";
import { startAgyWeb } from "../agy-web/server.js";

const MOCK_ACP_SCRIPT = `
const dec = new TextDecoder();
let buf = "";
const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

let pendingPermResolve = null;
let sessionSeq = 1;
const sessions = new Map([
  ["ses_existing", { title: "Existing Chat", updatedAt: "2026-12-04T07:00:00Z", history: [
    { role: "user", text: "Hello history" },
    { role: "assistant", text: "Welcome back!" },
  ]}],
]);

let configOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];

async function handle(msg) {
  if (msg.id !== undefined && !msg.method) {
    if (pendingPermResolve) {
      const fn = pendingPermResolve;
      pendingPermResolve = null;
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock ACP", version: "0.0.1" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      },
    });
    return;
  }

  if (msg.method === "session/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessions: [...sessions.entries()].map(([sessionId, s]) => ({
          sessionId,
          cwd: "/tmp/ws",
          title: s.title,
          updatedAt: s.updatedAt,
        })),
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = "ses_new_" + (sessionSeq++);
    sessions.set(sid, { title: "New Chat", updatedAt: new Date().toISOString(), history: [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "plan", description: "Plan carefully" }],
        },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    const s = sessions.get(sid);
    if (!s) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not found" } });
      return;
    }
    for (const h of s.history) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: h.role === "user" ? "user_message_chunk" : "agent_message_chunk",
            content: { type: "text", text: h.text },
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params;
    configOptions = configOptions.map((c) => (c.id === configId ? { ...c, currentValue: value } : c));
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const textBlock = (msg.params.prompt || []).find((b) => b.type === "text")?.text || "";
    const sess = sessions.get(sid);
    if (sess) sess.history.push({ role: "user", text: textBlock });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } },
      },
    });

    if (textBlock.includes("EMIT_PLAN")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: "Inspect codebase", status: "completed" },
              { content: "Implement feature", status: "in_progress" },
              { content: "Run tests", status: "pending" },
            ],
          },
        },
      });
    }

    if (textBlock.includes("EMIT_UPDATE_STEPS")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_steps_1",
            name: "update_steps",
            title: "Run update_steps",
            kind: "other",
            status: "in_progress",
            args: {
              steps: [
                { status: "in_progress", title: "Step A" },
                { status: "pending", title: "Step B" },
              ],
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_steps_1",
            status: "completed",
            rawOutput: "OK",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_cmd_1",
            name: "run_command",
            title: "echo hello",
            kind: "execute",
            status: "completed",
            args: { CommandLine: "echo hello", toolSummary: "Say hello" },
            rawOutput: { output: "Command exited with code 0.\\n\\nCommand output:\\nhello\\n", exit_code: 0 },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_edit_1",
            name: "edit_file",
            title: "File demo.js",
            kind: "edit",
            status: "completed",
            args: { Path: "/tmp/ws/demo.js", Target: "const a = 1;", Replacement: "const a = 2;" },
            rawOutput: {},
          },
        },
      });
    }

    if (textBlock.includes("NEED_PERM")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_1",
            name: "run_command",
            title: "Run echo hi",
            status: "in_progress",
            args: { cmd: "echo hi" },
          },
        },
      });

      const permOutcome = await new Promise((resolve) => {
        pendingPermResolve = resolve;
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run echo hi", rawInput: { cmd: "echo hi" } },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_1",
            status: "completed",
            rawOutput: "perm=" + permOutcome?.outcome?.optionId,
          },
        },
      });
    }

    const replyText = "Echo: " + textBlock;
    if (sess) sess.history.push({ role: "assistant", text: replyText });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 1234, size: 1000000 } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { totalTokens: 1234 } },
    });
    return;
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    handle(JSON.parse(line));
  }
}
`;

test("agy-web serves UI with Basic Auth + cookie WS auth and streams ACP turns + permissions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-test-"));
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    password: "secret-pass",
    acpCommand: ["bun", mockPath],
  });

  const basicHeader = "Basic " + Buffer.from("opencode:secret-pass").toString("base64");
  const url = (p) => new URL(p, instance.url);

  try {
    // Unauthenticated request rejected
    expect((await fetch(url("/"))).status).toBe(401);
    expect((await fetch(url("/api/health"))).status).toBe(401);

    // Authenticated static + cookie issuance
    const homeRes = await fetch(url("/"), { headers: { Authorization: basicHeader } });
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("Agy WebUI");
    const setCookie = homeRes.headers.get("set-cookie");
    expect(setCookie).toContain("agy_web_auth=");
    const cookieHeader = setCookie.split(";")[0];

    // Static allowlist and method guard
    expect((await fetch(url("/server.js"), { headers: { Cookie: cookieHeader } })).status).toBe(404);
    expect((await fetch(url("/"), { method: "POST", headers: { Cookie: cookieHeader } })).status).toBe(405);

    // List and load existing session via cookie auth
    const listData = await (await fetch(url("/api/sessions"), { headers: { Cookie: cookieHeader } })).json();
    expect(listData.sessions.map((s) => s.sessionId)).toContain("ses_existing");

    const loaded = await (await fetch(url("/api/sessions/ses_existing"), { headers: { Cookie: cookieHeader } })).json();
    expect(loaded.snapshot.messages.map((m) => [m.type, m.text])).toEqual([
      ["user", "Hello history"],
      ["assistant", "Welcome back!"],
    ]);

    // Create new session & switch model
    const created = await (
      await fetch(url("/api/sessions"), {
        method: "POST",
        headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json();
    const sid = created.snapshot.sessionId;
    expect(sid).toBe("ses_new_1");

    const cfg = await (
      await fetch(url(`/api/sessions/${sid}/config`), {
        method: "POST",
        headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "gemini-4-hydrogen" }),
      })
    ).json();
    expect(cfg.configOptions.find((o) => o.id === "model").currentValue).toBe("gemini-4-hydrogen");

    // Connect WebSocket using only the issued session cookie (mobile Safari pattern)
    const wsUrl = url(`/ws?sessionId=${sid}`).toString().replace(/^http/, "ws");
    const wsEvents = [];
    let turnEndResolve;
    const turnEndPromise = new Promise((r) => (turnEndResolve = r));

    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader } });
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", reject);
    });

    ws.addEventListener("message", async (ev) => {
      const msg = JSON.parse(String(ev.data));
      wsEvents.push(msg);
      if (msg.type === "permission_request") {
        await fetch(url(`/api/permissions/${msg.permission.requestId}`), {
          method: "POST",
          headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ optionId: "allow_once" }),
        });
      }
      if (msg.type === "turn_end") {
        turnEndResolve(msg);
      }
    });

    // Trigger prompt that requests permission, runs tool, streams thought + answer
    const promptRes = await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Please run NEED_PERM" }),
    });
    expect(promptRes.status).toBe(202);

    const endMsg = await turnEndPromise;
    expect(endMsg.stopReason).toBe("end_turn");
    ws.close();

    // Verify reconnect snapshot holds complete timeline with resolved tool output
    const snapRes = await (await fetch(url(`/api/sessions/${sid}`), { headers: { Cookie: cookieHeader } })).json();
    const types = snapRes.snapshot.messages.map((m) => m.type);
    expect(types).toEqual(["user", "thought", "tool", "assistant"]);
    expect(snapRes.snapshot.messages[2].output).toBe("perm=allow_once");
    expect(snapRes.snapshot.messages[3].text).toBe("Echo: Please run NEED_PERM");
    expect(snapRes.snapshot.pendingPermissions).toEqual([]);
    expect(snapRes.snapshot.usage).toEqual({ used: 1234, size: 1000000 });
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web hydrates historical uploaded images from transcript and serves media safely", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-media-"));
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const brainRoot = path.join(dir, "brain");
  const sid = "ses_existing";
  const logsDir = path.join(brainRoot, sid, ".system_generated", "logs");
  const mediaDir = path.join(brainRoot, sid, ".user_uploaded");
  await mkdir(logsDir, { recursive: true });
  await mkdir(mediaDir, { recursive: true });
  await writeFile(path.join(mediaDir, "uploaded_media_1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await writeFile(path.join(mediaDir, "uploaded_media_2.gif"), Buffer.from("GIF89a"));
  await writeFile(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-04T08:00:00Z",
        content: `<USER_REQUEST>\nHello history\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${mediaDir}/uploaded_media_1.jpg\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2026-12-04T08:01:00Z",
        content: `<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${mediaDir}/uploaded_media_2.gif\n</ADDITIONAL_METADATA>`,
      }),
    ].join("\n") + "\n",
  );

  // Direct unit check on hydration helper
  const hydrated = hydrateMessagesWithTranscriptImages(
    [
      { id: "u1", type: "user", text: "Hello history", images: [] },
      { id: "a1", type: "assistant", text: "Welcome back!" },
      { id: "a2", type: "assistant", text: "Nice GIF!" },
    ],
    brainRoot,
    sid,
  );
  expect(hydrated.map((m) => [m.type, m.text, m.images?.map((i) => i.filename) || []])).toEqual([
    ["user", "Hello history", ["uploaded_media_1.jpg"]],
    ["assistant", "Welcome back!", []],
    ["user", "", ["uploaded_media_2.gif"]],
    ["assistant", "Nice GIF!", []],
  ]);

  // Unit check: image-only FIRST turn must stay before the first reply and hydrate first-turn timestamps,
  // and an image-only follow-up after a multi-part assistant reply must be placed after all parts.
  const imgFirstSid = "ses_image_first";
  const imgFirstLogs = path.join(brainRoot, imgFirstSid, ".system_generated", "logs");
  await mkdir(imgFirstLogs, { recursive: true });
  await writeFile(
    path.join(imgFirstLogs, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-10T00:12:07Z",
        content: `<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${brainRoot}/${imgFirstSid}/.user_uploaded/first_pic.jpg\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T00:12:08Z",
        thinking: "Inspecting uploaded photo...",
        tool_calls: [{ name: "read_file" }],
        content: "Part 1 before tool",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T00:12:54Z",
        thinking: "Composing final reply...",
        content: "First full reply",
      }),
      JSON.stringify({
        step_index: 3,
        type: "USER_INPUT",
        created_at: "2026-12-10T00:15:58Z",
        content: `<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${brainRoot}/${imgFirstSid}/.user_uploaded/second_pic.jpg\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T00:16:02Z",
        content: "Second reply",
      }),
    ].join("\n") + "\n",
  );
  const replayedImgFirst = hydrateMessagesWithTranscriptImages(
    [
      { id: "th1", type: "thought", text: "Inspecting uploaded photo...", timestamp: "2099-01-01T00:00:00Z" },
      { id: "tl1", type: "tool", name: "read_file", timestamp: "2099-01-01T00:00:00Z" },
      { id: "as1a", type: "assistant", text: "Part 1 before tool", timestamp: "2099-01-01T00:00:00Z" },
      { id: "th2", type: "thought", text: "Composing final reply...", timestamp: "2099-01-01T00:00:00Z" },
      { id: "as1b", type: "assistant", text: "First full reply", timestamp: "2099-01-01T00:00:00Z" },
      { id: "as2", type: "assistant", text: "Second reply", timestamp: "2099-01-01T00:00:00Z" },
    ],
    brainRoot,
    imgFirstSid,
  );
  expect(
    replayedImgFirst.map((m) => [m.type, m.timestamp, m.images?.map((i) => i.filename) || []]),
  ).toEqual([
    ["user", "2026-12-10T00:12:07Z", ["first_pic.jpg"]],
    ["thought", "2026-12-10T00:12:08Z", []],
    ["tool", "2026-12-10T00:12:08Z", []],
    ["assistant", "2026-12-10T00:12:08Z", []],
    ["thought", "2026-12-10T00:12:54Z", []],
    ["assistant", "2026-12-10T00:12:54Z", []],
    ["user", "2026-12-10T00:15:58Z", ["second_pic.jpg"]],
    ["assistant", "2026-12-10T00:16:02Z", []],
  ]);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    const loaded = await (await fetch(url(`/api/sessions/${sid}`), { headers: auth })).json();
    const userImgs = loaded.snapshot.messages.filter((m) => m.type === "user").map((m) => m.images?.[0]?.url);
    expect(userImgs).toEqual([
      "/api/sessions/ses_existing/media/uploaded_media_1.jpg",
      "/api/sessions/ses_existing/media/uploaded_media_2.gif",
    ]);

    const imgRes = await fetch(url("/api/sessions/ses_existing/media/uploaded_media_2.gif"), { headers: auth });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/gif");
    expect(imgRes.headers.get("cache-control")).toContain("max-age=86400");
    expect(await imgRes.text()).toBe("GIF89a");

    // Reject traversal & unauthenticated access
    expect((await fetch(url("/api/sessions/ses_existing/media/uploaded_media_2.gif"))).status).toBe(401);
    expect((await fetch(url("/api/sessions/ses_existing/media/..%2Fsecret.txt"), { headers: auth })).status).toBe(404);
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web rewind creates a clean session with prior context injected once and returns draft", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-rewind-"));
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    // Load existing session ("Hello history" -> "Welcome back!"), switch model, and send a second "bad" turn
    await fetch(url("/api/sessions/ses_existing"), { headers: auth });
    await fetch(url("/api/sessions/ses_existing/config"), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ configId: "model", value: "gemini-4-hydrogen" }),
    });

    // Connect WS to observe turn_end cleanly
    const wsUrl = url("/ws?sessionId=ses_existing").toString().replace(/^http/, "ws");
    const ws = new WebSocket(wsUrl, { headers: auth });
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
    const waitTurnEnd = (targetSid) =>
      new Promise((res) => {
        const handler = (ev) => {
          const m = JSON.parse(String(ev.data));
          if (m.type === "turn_end" && m.sessionId === targetSid) {
            ws.removeEventListener("message", handler);
            res(m);
          }
        };
        ws.addEventListener("message", handler);
      });

    const p1 = waitTurnEnd("ses_existing");
    await fetch(url("/api/sessions/ses_existing/prompt"), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Bad turn prompt" }),
    });
    await p1;

    const beforeRewind = await (await fetch(url("/api/sessions/ses_existing"), { headers: auth })).json();
    const badUserMsg = beforeRewind.snapshot.messages.find((m) => m.type === "user" && m.text === "Bad turn prompt");
    expect(badUserMsg).toBeTruthy();

    // Validation checks
    expect(
      (
        await fetch(url("/api/sessions/ses_existing/rewind"), {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(url("/api/sessions/ses_existing/rewind"), {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ messageId: "nonexistent" }),
        })
      ).status,
    ).toBe(404);

    // Rewind to the bad turn
    const rewindRes = await fetch(url("/api/sessions/ses_existing/rewind"), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: badUserMsg.id }),
    });
    expect(rewindRes.status).toBe(201);
    const rewound = await rewindRes.json();
    const newSid = rewound.snapshot.sessionId;
    expect(newSid).not.toBe("ses_existing");
    expect(rewound.draft.text).toBe("Bad turn prompt");
    expect(rewound.snapshot.configOptions.find((o) => o.id === "model").currentValue).toBe("gemini-4-hydrogen");
    expect(rewound.snapshot.messages.map((m) => m.type)).toEqual(["user", "assistant", "divider"]);

    // Subscribe to new session and send a clean revised prompt
    ws.send(JSON.stringify({ type: "subscribe", sessionId: newSid, silent: true }));
    const p2 = waitTurnEnd(newSid);
    await fetch(url(`/api/sessions/${newSid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Revised good prompt" }),
    });
    await p2;

    const afterFirst = await (await fetch(url(`/api/sessions/${newSid}`), { headers: auth })).json();
    const lastUser = afterFirst.snapshot.messages.filter((m) => m.type === "user").at(-1);
    const lastReply = afterFirst.snapshot.messages.filter((m) => m.type === "assistant").at(-1);
    // UI user bubble stays clean without hidden rewind wrapper
    expect(lastUser.text).toBe("Revised good prompt");
    // Mock ACP echoed the full prompt it received: includes prior context, excludes bad turn
    expect(lastReply.text).toContain("Hello history");
    expect(lastReply.text).toContain("Welcome back!");
    expect(lastReply.text).toContain("Revised good prompt");
    expect(lastReply.text).not.toContain("Bad turn prompt");

    // Second prompt should NOT re-inject the rewind context wrapper
    const p3 = waitTurnEnd(newSid);
    await fetch(url(`/api/sessions/${newSid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Follow-up turn" }),
    });
    await p3;
    const afterSecond = await (await fetch(url(`/api/sessions/${newSid}`), { headers: auth })).json();
    const secondReply = afterSecond.snapshot.messages.filter((m) => m.type === "assistant").at(-1);
    expect(secondReply.text).toBe("Echo: Follow-up turn");

    // Reloading the rewound session from ACP (simulating server restart or ↻ reload)
    // must reconstruct the prior turns + divider instead of hiding them.
    const reloaded = await (await fetch(url(`/api/sessions/${newSid}?reload=1`), { headers: auth })).json();
    expect(reloaded.snapshot.messages.map((m) => [m.type, m.text])).toEqual([
      ["user", "Hello history"],
      ["assistant", "Welcome back!"],
      ["divider", "已回溯至此 · 后续内容已清除"],
      ["user", "Revised good prompt"],
      ["assistant", lastReply.text],
      ["user", "Follow-up turn"],
      ["assistant", "Echo: Follow-up turn"],
    ]);

    // Unit check: markdown horizontal rules inside assistant replies do not split turns
    const expanded = expandRewindContextMessages([
      {
        id: "u-rewound",
        type: "user",
        text:
          "<!-- agy-web-rewind-context -->\n" +
          "以下是回溯节点之前的对话历史：\n\n" +
          "User:\nFirst Q\n\n---\n\nAssistant:\nPart A\n\n---\n\nPart B\n" +
          "<!-- /agy-web-rewind-context -->\n\nNew Q",
      },
    ]);
    expect(expanded.map((m) => [m.type, m.text])).toEqual([
      ["user", "First Q"],
      ["assistant", "Part A\n\n---\n\nPart B"],
      ["divider", "已回溯至此 · 后续内容已清除"],
      ["user", "New Q"],
    ]);

    ws.close();
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web rewind copies prior images into the new session and restores them on reload even after source cleanup", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-rewind-img-"));
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const brainRoot = path.join(dir, "brain");
  const sid = "ses_existing";
  const logsDir = path.join(brainRoot, sid, ".system_generated", "logs");
  const mediaDir = path.join(brainRoot, sid, ".user_uploaded");
  await mkdir(logsDir, { recursive: true });
  await mkdir(mediaDir, { recursive: true });
  await writeFile(path.join(mediaDir, "pic1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await writeFile(path.join(mediaDir, "anim2.gif"), Buffer.from("GIF89a"));
  await writeFile(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-04T08:00:00Z",
        content: `<USER_REQUEST>\nHello history\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${mediaDir}/pic1.jpg\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2026-12-04T08:01:00Z",
        content: `<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n- ${mediaDir}/anim2.gif\n</ADDITIONAL_METADATA>`,
      }),
    ].join("\n") + "\n",
  );

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    // Load existing session (has pic1.jpg on "Hello history" + image-only anim2.gif) and add a bad turn
    const wsUrl = url(`/ws?sessionId=${sid}`).toString().replace(/^http/, "ws");
    const ws = new WebSocket(wsUrl, { headers: auth });
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
    const waitTurnEnd = (targetSid) =>
      new Promise((res) => {
        const handler = (ev) => {
          const m = JSON.parse(String(ev.data));
          if (m.type === "turn_end" && m.sessionId === targetSid) {
            ws.removeEventListener("message", handler);
            res(m);
          }
        };
        ws.addEventListener("message", handler);
      });

    await fetch(url(`/api/sessions/${sid}`), { headers: auth });
    const p1 = waitTurnEnd(sid);
    await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Bad turn after images" }),
    });
    await p1;

    const loaded = await (await fetch(url(`/api/sessions/${sid}`), { headers: auth })).json();
    const badMsg = loaded.snapshot.messages.find((m) => m.type === "user" && m.text === "Bad turn after images");
    expect(badMsg).toBeTruthy();

    // Rewind to the bad turn
    const rewound = await (
      await fetch(url(`/api/sessions/${sid}/rewind`), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: badMsg.id }),
      })
    ).json();
    const newSid = rewound.snapshot.sessionId;

    // Preview images already point to the new session's copied media files
    const previewUsers = rewound.snapshot.messages.filter((m) => m.type === "user");
    expect(previewUsers.map((m) => m.images?.[0]?.url)).toEqual([
      `/api/sessions/${newSid}/media/rewind_1.jpg`,
      `/api/sessions/${newSid}/media/rewind_2.gif`,
    ]);

    // Send first post-rewind turn, then delete the old source session's directory completely
    ws.send(JSON.stringify({ type: "subscribe", sessionId: newSid, silent: true }));
    const p2 = waitTurnEnd(newSid);
    await fetch(url(`/api/sessions/${newSid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Clean turn" }),
    });
    await p2;
    await rm(path.join(brainRoot, sid), { recursive: true, force: true });

    // Reload from ACP and verify both pre-rewind images survive and serve HTTP 200
    const reloaded = await (await fetch(url(`/api/sessions/${newSid}?reload=1`), { headers: auth })).json();
    const reloadedUsers = reloaded.snapshot.messages.filter((m) => m.type === "user");
    expect(reloadedUsers.map((m) => [m.text, m.images?.map((i) => i.url) || []])).toEqual([
      ["Hello history", [`/api/sessions/${newSid}/media/rewind_1.jpg`]],
      ["", [`/api/sessions/${newSid}/media/rewind_2.gif`]],
      ["Clean turn", []],
    ]);

    const gifRes = await fetch(url(`/api/sessions/${newSid}/media/rewind_2.gif`), { headers: auth });
    expect(gifRes.status).toBe(200);
    expect(gifRes.headers.get("content-type")).toBe("image/gif");
    expect(await gifRes.text()).toBe("GIF89a");

    ws.close();
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web supports account quota query, plan updates, and session deletion", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-extras-"));
  const mockPath = path.join(dir, "mock-acp.js");
  const quotaScriptPath = path.join(dir, "mock-quota.js");
  const quotaCounterPath = path.join(dir, "quota-count.txt");
  const cleanScriptPath = path.join(dir, "mock-clean.js");
  const cleanedLogPath = path.join(dir, "cleaned.txt");

  await writeFile(mockPath, MOCK_ACP_SCRIPT);
  await writeFile(
    quotaScriptPath,
    `
import fs from "node:fs";
const p = ${JSON.stringify(quotaCounterPath)};
const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) + 1 : 1;
fs.writeFileSync(p, String(n));
const frac = Math.max(0, 0.95 - (n - 1) * 0.1);
process.stdout.write(JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      description: "Shared limits",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon",
          buckets: [
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: frac, reset_time: "2026-12-04T12:18:20Z" },
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.98, reset_time: "2026-12-10T11:13:12Z" }
          ]
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5",
          buckets: [
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }
          ]
        }
      ]
    }
  }
}));
`,
  );
  const brainRoot = path.join(dir, "antigravity-cli", "brain");
  const conversationsDir = path.join(dir, "antigravity-cli", "conversations");
  await mkdir(brainRoot, { recursive: true });
  await mkdir(conversationsDir, { recursive: true });

  await writeFile(
    cleanScriptPath,
    `
import fs from "node:fs";
const id = process.argv[2] || "";
if (id === "fail_clean") {
  process.stderr.write("disk busy");
  process.exit(1);
}
if (id === "ses_existing" || id === "still_on_disk") {
  process.stderr.write('Error: conversation "' + id + '" not found');
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(cleanedLogPath)}, id + "\\n");
`,
  );

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    password: "pw",
    acpCommand: ["bun", mockPath],
    quotaCommand: ["bun", quotaScriptPath],
    cleanCommand: ["bun", cleanScriptPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    // 1) Quota query, normalization of epoch-0 reset_time, caching, and forced refresh
    const q1 = await (await fetch(url("/api/quota"), { headers: auth })).json();
    expect(q1.quota.groups.length).toBe(2);
    expect(q1.quota.groups[0].buckets[0].remainingPercent).toBe(95);
    expect(q1.quota.groups[0].buckets[0].resetTime).toBe("2026-12-04T12:18:20Z");
    expect(q1.quota.groups[1].buckets[0].resetTime).toBeNull();

    // Cached call should not re-invoke script
    const q2 = await (await fetch(url("/api/quota"), { headers: auth })).json();
    expect(q2.quota.groups[0].buckets[0].remainingPercent).toBe(95);

    // Forced refresh should re-invoke script
    const q3 = await (await fetch(url("/api/quota?refresh=1"), { headers: auth })).json();
    expect(q3.quota.groups[0].buckets[0].remainingPercent).toBe(85);

    // 2) Plan updates stream over WS and persist on snapshot
    const created = await (
      await fetch(url("/api/sessions"), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json();
    const sid = created.snapshot.sessionId;

    const wsUrl = url(`/ws?sessionId=${sid}`).toString().replace(/^http/, "ws");
    const ws = new WebSocket(wsUrl, { headers: auth });
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });

    const seen = [];
    const turnDone = new Promise((res) => {
      ws.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data));
        seen.push(m);
        if (m.type === "turn_end" && m.sessionId === sid) res(m);
      });
    });

    await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Please EMIT_PLAN now" }),
    });
    await turnDone;

    expect(seen.some((m) => m.type === "session_update" && Array.isArray(m.snapshotDelta?.plan))).toBe(true);
    const snap = await (await fetch(url(`/api/sessions/${sid}`), { headers: auth })).json();
    expect(snap.snapshot.plan.map((p) => [p.content, p.status])).toEqual([
      ["Inspect codebase", "completed"],
      ["Implement feature", "in_progress"],
      ["Run tests", "pending"],
    ]);

    // 3) Delete session rejects bad IDs, surfaces clean failures, filters ACP's stale
    // session/list cache, cleans orphan brain dirs, and handles ghost not-found sessions
    expect((await fetch(url("/api/sessions/bad..id"), { method: "DELETE", headers: auth })).status).toBe(400);
    expect((await fetch(url("/api/sessions/fail_clean"), { method: "DELETE", headers: auth })).status).toBe(500);

    await writeFile(path.join(conversationsDir, "still_on_disk.db"), "sqlite");
    expect((await fetch(url("/api/sessions/still_on_disk"), { method: "DELETE", headers: auth })).status).toBe(500);

    const orphanBrainDir = path.join(brainRoot, sid);
    await mkdir(orphanBrainDir, { recursive: true });
    await writeFile(path.join(orphanBrainDir, "note.txt"), "temp");

    const deletedEvent = new Promise((res) => {
      ws.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.type === "session_deleted" && m.sessionId === sid) res(m);
      });
    });
    const delRes = await fetch(url(`/api/sessions/${sid}`), { method: "DELETE", headers: auth });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).ok).toBe(true);
    await deletedEvent;
    expect(await Bun.file(cleanedLogPath).text()).toContain(`${sid}\n`);

    // Even though mock ACP still keeps sid in its in-memory session/list, bridge filters it out
    const listAfterDelete = await (await fetch(url("/api/sessions"), { headers: auth })).json();
    expect(listAfterDelete.sessions.some((s) => s.sessionId === sid)).toBe(false);
    expect((await fetch(url(`/api/sessions/${sid}`), { headers: auth })).status).toBe(404);
    expect(await Bun.file(path.join(orphanBrainDir, "note.txt")).exists()).toBe(false);

    // Already-removed-from-disk ghost session (clean reports "not found", no .db on disk) still deletes cleanly
    const ghostDel = await fetch(url("/api/sessions/ses_existing"), { method: "DELETE", headers: auth });
    expect(ghostDel.status).toBe(200);
    const listAfterGhost = await (await fetch(url("/api/sessions"), { headers: auth })).json();
    expect(listAfterGhost.sessions.some((s) => s.sessionId === "ses_existing")).toBe(false);

    ws.close();
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web maps update_steps to plan dock, unwraps tool outputs, and hydrates transcript timestamps", async () => {
  // Unit check: stringified steps and todos aliases
  expect(
    extractPlanEntriesFromToolCall({
      args: { steps: JSON.stringify([{ title: "One", status: "done" }, { title: "Two", status: "in_progress" }]) },
    }),
  ).toEqual([
    { content: "One", status: "done" },
    { content: "Two", status: "in_progress" },
  ]);

  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-ui-improvements-"));
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  // Unit check: transcript hydration restores user, thought, tool, and assistant timestamps
  const brainRoot = path.join(dir, "brain");
  const histSid = "ses_ts_check";
  const logsDir = path.join(brainRoot, histSid, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-03T09:10:00Z",
        content: "<USER_REQUEST>\nFirst question\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-03T09:10:05Z",
        thinking: "Checking files first",
        tool_calls: [
          { name: "update_steps", args: { steps: [] } },
          { name: "read_file", args: { Path: "/tmp/a.js" } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-03T09:10:18Z",
        content: "Here is the answer.",
      }),
    ].join("\n") + "\n",
  );

  const hydrated = hydrateMessagesWithTranscriptImages(
    [
      { id: "m1", type: "user", text: "First question", timestamp: "2026-12-04T16:00:00Z" },
      { id: "m2", type: "thought", text: "Checking files first", timestamp: "2026-12-04T16:00:00Z" },
      { id: "m3", type: "tool", name: "read_file", timestamp: "2026-12-04T16:00:00Z" },
      { id: "m4", type: "assistant", text: "Here is the answer.", timestamp: "2026-12-04T16:00:00Z" },
    ],
    brainRoot,
    histSid,
  );
  expect(hydrated.map((m) => [m.type, m.timestamp])).toEqual([
    ["user", "2026-12-03T09:10:00Z"],
    ["thought", "2026-12-03T09:10:05Z"],
    ["tool", "2026-12-03T09:10:05Z"],
    ["assistant", "2026-12-03T09:10:18Z"],
  ]);

  // Unit check: rewind timestamp tag preserved and stripped cleanly
  const expanded = expandRewindContextMessages([
    {
      id: "u-rewound",
      type: "user",
      timestamp: "2026-12-04T12:00:00Z",
      text:
        "<!-- agy-web-rewind-context -->\n" +
        "以下是回溯节点之前的对话历史：\n\n" +
        "User:\n<!-- agy-web-ts: 2026-12-03T09:10:00Z -->\nEarlier Q\n\n---\n\n" +
        "Assistant:\n<!-- agy-web-ts: 2026-12-03T09:10:20Z -->\nEarlier A\n" +
        "<!-- /agy-web-rewind-context -->\n\nNew Q",
    },
  ]);
  expect(expanded.map((m) => [m.type, m.text, m.timestamp])).toEqual([
    ["user", "Earlier Q", "2026-12-03T09:10:00Z"],
    ["assistant", "Earlier A", "2026-12-03T09:10:20Z"],
    ["divider", "已回溯至此 · 后续内容已清除", "2026-12-04T12:00:00Z"],
    ["user", "New Q", "2026-12-04T12:00:00Z"],
  ]);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    const created = await (
      await fetch(url("/api/sessions"), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json();
    const sid = created.snapshot.sessionId;

    const wsUrl = url(`/ws?sessionId=${sid}`).toString().replace(/^http/, "ws");
    const ws = new WebSocket(wsUrl, { headers: auth });
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });

    const wsMsgs = [];
    const done = new Promise((res) => {
      ws.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data));
        wsMsgs.push(m);
        if (m.type === "turn_end" && m.sessionId === sid) res(m);
      });
    });

    await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Run EMIT_UPDATE_STEPS" }),
    });
    await done;

    // update_steps streamed as plan delta and suppressed from tool cards
    expect(wsMsgs.some((m) => m.type === "session_update" && Array.isArray(m.snapshotDelta?.plan))).toBe(true);
    const snap = await (await fetch(url(`/api/sessions/${sid}`), { headers: auth })).json();
    expect(snap.snapshot.plan).toEqual([
      { content: "Step A", status: "in_progress" },
      { content: "Step B", status: "pending" },
    ]);
    expect(snap.snapshot.messages.some((m) => m.name === "update_steps")).toBe(false);

    // run_command output unwrapped cleanly with exitCode; edit_file empty {} suppressed
    const cmdTool = snap.snapshot.messages.find((m) => m.name === "run_command");
    expect(cmdTool.exitCode).toBe(0);
    expect(cmdTool.output).toBe("Command exited with code 0.\n\nCommand output:\nhello\n");
    const editTool = snap.snapshot.messages.find((m) => m.name === "edit_file");
    expect(editTool.output).toBe("");

    ws.close();
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web serves local file browser API openly by default and supports optional root restriction", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-files-"));
  const workspaceDir = path.join(dir, "workspace");
  const realBrainDir = path.join(dir, "real-brain");
  const linkedBrainDir = path.join(dir, "linked-brain");
  const outsideDir = path.join(dir, "outside");

  await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
  await mkdir(path.join(realBrainDir, "conv-1"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(realBrainDir, linkedBrainDir);

  await writeFile(path.join(workspaceDir, "hello.js"), "const greeting = 'hi';\nexport default greeting;\n");
  await writeFile(path.join(workspaceDir, ".hidden-note"), "secret-ish hidden file\n");
  await writeFile(path.join(workspaceDir, "docs", "笔记.md"), "# 标题\n\n参见 [hello](../hello.js#L1)\n");
  await writeFile(path.join(workspaceDir, "docs", "plot.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>');
  await writeFile(path.join(workspaceDir, "docs", "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  await writeFile(path.join(workspaceDir, "docs", "blob.bin"), Buffer.from([0x01, 0x00, 0x02, 0x00, 0xff]));
  await writeFile(path.join(workspaceDir, "docs", "huge.txt"), "a".repeat(600 * 1024));
  await writeFile(path.join(realBrainDir, "conv-1", "plan.md"), "# Artifact Plan\n");
  await writeFile(path.join(outsideDir, "secret.txt"), "outside note\n");
  await writeFile(path.join(outsideDir, "sibling.txt"), "sibling note\n");
  await symlink(path.join(outsideDir, "secret.txt"), path.join(workspaceDir, "escape-link.txt"));

  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: workspaceDir,
    brainRoot: linkedBrainDir,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const restricted = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: workspaceDir,
    brainRoot: linkedBrainDir,
    restrictToRoots: true,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);
  const restrictedUrl = (p) => new URL(p, restricted.url);

  try {
    // Unauthenticated requests are blocked.
    expect((await fetch(url("/api/files/list"))).status).toBe(401);
    expect((await fetch(url("/api/files/read?path=hello.js"))).status).toBe(401);
    expect((await fetch(url("/api/files/raw?path=hello.js"))).status).toBe(401);
    expect((await fetch(url("/vendor/libs.js"))).status).toBe(401);

    // Static vendor assets are served safely and path traversal is rejected.
    const vendorJs = await fetch(url("/vendor/libs.js"), { headers: auth });
    expect(vendorJs.status).toBe(200);
    expect(vendorJs.headers.get("content-type")).toContain("application/javascript");
    const katexCss = await fetch(url("/vendor/katex.min.css"), { headers: auth });
    expect(katexCss.status).toBe(200);
    expect(katexCss.headers.get("content-type")).toContain("text/css");
    const katexFont = await fetch(url("/vendor/fonts/KaTeX_Main-Regular.woff2"), { headers: auth });
    expect(katexFont.status).toBe(200);
    expect(katexFont.headers.get("content-type")).toBe("font/woff2");
    expect((await fetch(url("/vendor/../server.js"), { headers: auth })).status).toBe(404);

    // Default open mode exposes workspace/artifacts/fs quick roots, allows navigating above workspace,
    // sorts dirs first, hides dot-files by default, and includes external symlinks.
    const listDefault = await (await fetch(url("/api/files/list"), { headers: auth })).json();
    expect(listDefault.isRoot).toBe(false);
    expect(listDefault.parentPath).toBe(dir);
    expect(listDefault.hiddenCount).toBe(1);
    expect(listDefault.entries.map((e) => e.name)).toEqual(["docs", "escape-link.txt", "hello.js"]);
    expect(listDefault.roots.map((r) => r.id)).toEqual(["workspace", "artifacts", "fs"]);

    const listHidden = await (await fetch(url("/api/files/list?showHidden=1"), { headers: auth })).json();
    expect(listHidden.entries.some((e) => e.name === ".hidden-note")).toBe(true);
    expect(listHidden.entries.some((e) => e.name === "escape-link.txt")).toBe(true);

    // Navigating to filesystem root `/` sets isRoot=true and parentPath=null.
    const listFsRoot = await (await fetch(url("/api/files/list?path=%2F"), { headers: auth })).json();
    expect(listFsRoot.isRoot).toBe(true);
    expect(listFsRoot.parentPath).toBeNull();
    expect(listFsRoot.rootId).toBe("fs");
    expect(listFsRoot.displayPath).toBe("/");

    // Read file via file:// URL with percent-encoded Chinese filename and line fragment.
    const encodedUri = `file://${workspaceDir}/docs/${encodeURIComponent("笔记.md")}#L1-L3`;
    const mdRes = await (
      await fetch(url(`/api/files/read?path=${encodeURIComponent(encodedUri)}`), { headers: auth })
    ).json();
    expect(mdRes.kind).toBe("text");
    expect(mdRes.isMarkdown).toBe(true);
    expect(mdRes.name).toBe("笔记.md");
    expect(mdRes.content).toContain("# 标题");

    // Relative link resolution using `base` directory.
    const relRes = await (
      await fetch(
        url(`/api/files/read?path=${encodeURIComponent("../hello.js")}&base=${encodeURIComponent(path.join(workspaceDir, "docs"))}`),
        { headers: auth },
      )
    ).json();
    expect(relRes.kind).toBe("text");
    expect(relRes.language).toBe("javascript");
    expect(relRes.lineCount).toBe(3);

    // Read artifact through symlinked brainRoot.
    const artRes = await (
      await fetch(url(`/api/files/read?path=${encodeURIComponent(path.join(linkedBrainDir, "conv-1", "plan.md"))}`), {
        headers: auth,
      })
    ).json();
    expect(artRes.kind).toBe("text");
    expect(artRes.rootId).toBe("artifacts");
    expect(artRes.content).toContain("# Artifact Plan");

    // Image, SVG, binary, huge text, and directory read handling.
    const imgRes = await (await fetch(url("/api/files/read?path=docs/pixel.png"), { headers: auth })).json();
    expect(imgRes.kind).toBe("image");
    expect(imgRes.mimeType).toBe("image/png");

    const svgRes = await (await fetch(url("/api/files/read?path=docs/plot.svg"), { headers: auth })).json();
    expect(svgRes.kind).toBe("svg");
    expect(svgRes.content).toContain("<svg");

    const binRes = await (await fetch(url("/api/files/read?path=docs/blob.bin"), { headers: auth })).json();
    expect(binRes.kind).toBe("binary");

    const hugeRes = await (await fetch(url("/api/files/read?path=docs/huge.txt"), { headers: auth })).json();
    expect(hugeRes.kind).toBe("text");
    expect(hugeRes.truncated).toBe(true);
    expect(hugeRes.content.length).toBeLessThan(600 * 1024);

    const dirRead = await (await fetch(url("/api/files/read?path=docs"), { headers: auth })).json();
    expect(dirRead.kind).toBe("directory");

    // Raw endpoint serves sandboxed CSP for SVG and attachment header on download=1.
    const rawSvg = await fetch(url("/api/files/raw?path=docs/plot.svg"), { headers: auth });
    expect(rawSvg.status).toBe(200);
    expect(rawSvg.headers.get("content-type")).toBe("image/svg+xml");
    expect(rawSvg.headers.get("content-security-policy")).toContain("sandbox");

    const dlMd = await fetch(url(`/api/files/raw?path=${encodeURIComponent("docs/笔记.md")}&download=1`), {
      headers: auth,
    });
    expect(dlMd.status).toBe(200);
    expect(dlMd.headers.get("content-disposition")).toContain("attachment;");
    expect(dlMd.headers.get("content-disposition")).toContain(encodeURIComponent("笔记.md"));

    // Default open mode allows reading outside workspace via relative traversal, absolute path, external symlink, and outside base.
    const outsideRel = await (
      await fetch(url("/api/files/read?path=../outside/secret.txt"), { headers: auth })
    ).json();
    expect(outsideRel.kind).toBe("text");
    expect(outsideRel.rootId).toBe("fs");
    expect(outsideRel.displayPath).toBe(path.join(outsideDir, "secret.txt"));
    expect(outsideRel.content).toBe("outside note\n");

    const outsideAbs = await (
      await fetch(url(`/api/files/read?path=${encodeURIComponent(path.join(outsideDir, "secret.txt"))}`), {
        headers: auth,
      })
    ).json();
    expect(outsideAbs.content).toBe("outside note\n");

    const outsideBaseRel = await (
      await fetch(
        url(`/api/files/read?path=sibling.txt&base=${encodeURIComponent(path.join(outsideDir, "secret.txt"))}`),
        { headers: auth },
      )
    ).json();
    expect(outsideBaseRel.content).toBe("sibling note\n");

    const escapeLinkRead = await (
      await fetch(url("/api/files/read?path=escape-link.txt"), { headers: auth })
    ).json();
    expect(escapeLinkRead.content).toBe("outside note\n");

    const escapeLinkRaw = await fetch(url("/api/files/raw?path=escape-link.txt"), { headers: auth });
    expect(escapeLinkRaw.status).toBe(200);
    expect(await escapeLinkRaw.text()).toBe("outside note\n");

    // Non-regular device files are rejected cleanly instead of blocking.
    expect((await fetch(url("/api/files/read?path=%2Fdev%2Fnull"), { headers: auth })).status).toBe(400);

    // Optional strict mode (`restrictToRoots: true`) restores workspace+artifacts boundary enforcement.
    const restrictedList = await (await fetch(restrictedUrl("/api/files/list"), { headers: auth })).json();
    expect(restrictedList.isRoot).toBe(true);
    expect(restrictedList.parentPath).toBeNull();
    expect(restrictedList.roots.map((r) => r.id)).toEqual(["workspace", "artifacts"]);
    expect(restrictedList.entries.map((e) => e.name)).toEqual(["docs", "hello.js"]);

    expect((await fetch(restrictedUrl("/api/files/read?path=../outside/secret.txt"), { headers: auth })).status).toBe(403);
    expect(
      (await fetch(restrictedUrl(`/api/files/read?path=${encodeURIComponent(path.join(outsideDir, "secret.txt"))}`), {
        headers: auth,
      })).status,
    ).toBe(403);
    expect((await fetch(restrictedUrl("/api/files/read?path=escape-link.txt"), { headers: auth })).status).toBe(403);
    expect((await fetch(restrictedUrl("/api/files/raw?path=escape-link.txt"), { headers: auth })).status).toBe(403);
  } finally {
    await instance.stop(true);
    await restricted.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web markdown renderer parses file links, KaTeX math, highlight.js code, and strips unsafe XSS", () => {
  expect(parseLocalFileHref("file:///home/bun/workspace/agy-web/server.js#L10-L25")).toEqual({
    path: "/home/bun/workspace/agy-web/server.js",
    lineStart: 10,
    lineEnd: 25,
    rawFragment: "L10-L25",
  });
  expect(parseLocalFileHref("file:///home/bun/workspace/%E7%AC%94%E8%AE%B0.md#L7")).toEqual({
    path: "/home/bun/workspace/笔记.md",
    lineStart: 7,
    lineEnd: 7,
    rawFragment: "L7",
  });
  expect(parseLocalFileHref("agy-web/server.js:12-30")).toEqual({
    path: "agy-web/server.js",
    lineStart: 12,
    lineEnd: 30,
    rawFragment: "",
  });
  expect(parseLocalFileHref("https://example.com")).toBeNull();
  expect(parseLocalFileHref("javascript:alert(1)")).toBeNull();
  expect(parseLocalFileHref("sidecar://panel")).toBeNull();
  expect(parseLocalFileHref("#heading")).toBeNull();

  const html = renderMarkdown(
    [
      "打开 [`server.js`](file:///home/bun/workspace/agy-web/server.js#L10-L25) 或 [文档](./docs/note.md)。",
      "",
      "![曲线图](plots/curve.png)",
      "",
      "预算每月 $10 到 $20，更新律 $\\alpha + \\beta_i = \\gamma$。",
      "",
      "$$",
      "Q_{t+1}(a) = Q_t(a) + \\alpha (r_t - Q_t(a))",
      "$$",
      "",
      "```python",
      "def update(q, r, alpha=0.1):",
      "    return q + alpha * (r - q)",
      "```",
      "",
      "| 列 A | 列 B |",
      "| --- | ---: |",
      "| 1 | 2 |",
      "",
      "- [x] 已完成",
      "- [ ] 待办",
      "",
      "安全测试：<script>alert(1)</script> 和 [点我](javascript:alert(2))",
    ].join("\n"),
    { basePath: "/home/bun/workspace" },
  );

  expect(html).toContain('class="md-file-link"');
  expect(html).toContain('data-file-path="/home/bun/workspace/agy-web/server.js"');
  expect(html).toContain('data-line-start="10"');
  expect(html).toContain('data-line-end="25"');
  expect(html).toContain("L10–25");
  expect(html).toContain('data-file-base="/home/bun/workspace"');
  expect(html).toContain('/api/files/raw?path=plots%2Fcurve.png');
  expect(html).toContain("预算每月 $10 到 $20");
  expect(html).toContain("katex");
  expect(html).toContain("md-math-block");
  expect(html).toContain("hljs-keyword");
  expect(html).toContain('class="md-table-wrap"');
  expect(html).toContain('class="task-list"');
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("javascript:alert(2)");

  const highlighted = highlightCodeLines("/* line 1\nline 2 */\nconst v = 1;", "javascript");
  expect(highlighted).toHaveLength(3);
  expect(highlighted[0]).toBe('<span class="hljs-comment">/* line 1</span>');
  expect(highlighted[1]).toBe('<span class="hljs-comment">line 2 */</span>');
  expect(highlighted[2]).toContain('<span class="hljs-keyword">const</span>');
});

test("session-activity aggregates live background tasks, subagents, restarts, and FIFO tool timelines", async () => {
  const brainRoot = await mkdtemp(path.join(os.tmpdir(), "agy-activity-unit-"));
  const parentId = "ses_parent_1";
  const subA = "sub_alpha_1";
  const subB = "sub_beta_2";
  const otherSub = "sub_unrelated_9";

  try {
    expect(cleanTerminalLog("\x1b[32mdownloading 10%\rdownloading 100%\x1b[0m\ndone")).toBe(
      "downloading 100%\ndone",
    );

    const parentLogs = path.join(brainRoot, parentId, ".system_generated", "logs");
    const parentTasks = path.join(brainRoot, parentId, ".system_generated", "tasks");
    const parentMsgs = path.join(brainRoot, parentId, ".system_generated", "messages");
    await mkdir(parentLogs, { recursive: true });
    await mkdir(parentTasks, { recursive: true });
    await mkdir(parentMsgs, { recursive: true });

    const parentTranscript = [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T10:00:00Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"bun test --watch"',
              toolSummary: '"Run background build"',
              WaitMsBeforeAsync: "500",
            },
          },
          {
            name: "invoke_subagent",
            args: {
              Role: '"Code Researcher"',
              TypeName: '"research"',
              Model: '"flash_lite"',
              Prompt: '"Inspect package.json and report name"',
            },
          },
          {
            name: "invoke_subagent",
            args: {
              Role: '"Killed Worker"',
              TypeName: '"self"',
              Prompt: '"Do slow work"',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-06T10:00:01Z",
        content: [
          "Created At: 2026-12-06T10:00:01Z",
          `Tool is running as a background task with task id: ${parentId}/task-2`,
          "Task Description: bun test --watch",
          `Task logs are available at: file://${path.join(parentTasks, "task-2.log")}`,
        ].join("\n"),
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T10:00:02Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${subA}",\n  "logAbsoluteUri": "file://${brainRoot}/${subA}/.system_generated/logs/transcript.jsonl"\n}`,
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T10:00:02Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${subB}"\n}`,
      },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T10:00:05Z",
        tool_calls: [
          {
            name: "manage_subagents",
            args: {
              Action: '"kill"',
              ConversationIds: JSON.stringify([subB]),
            },
          },
        ],
      },
    ];
    await writeFile(
      path.join(parentLogs, "transcript.jsonl"),
      parentTranscript.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    await writeFile(
      path.join(parentTasks, "task-2.log"),
      "\x1b[36mstep 1\rstep 2 compiling...\x1b[0m\n",
    );

    // Subagent A currently running two parallel tools (first completed, second still running).
    const subALogs = path.join(brainRoot, subA, ".system_generated", "logs");
    await mkdir(subALogs, { recursive: true });
    await writeFile(
      path.join(subALogs, "transcript.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:03Z",
          model: "gemini-4-hydrogen",
          thinking: "Checking package metadata first.",
          tool_calls: [
            { name: "read_file", args: { Path: '"/home/bun/workspace/agy-web/package.json"' } },
            { name: "grep_search", args: { Query: '"activity"' } },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-06T10:00:04Z",
          content: "Created At: 2026-12-06T10:00:04Z\nCompleted At: 2026-12-06T10:00:04Z\n{\"name\": \"agy-web\"}",
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    // Unrelated subagent dir on disk should never be readable via parentId.
    const otherLogs = path.join(brainRoot, otherSub, ".system_generated", "logs");
    await mkdir(otherLogs, { recursive: true });
    await writeFile(path.join(otherLogs, "transcript.jsonl"), "{}\n");

    const runningAct = readSessionActivity(brainRoot, parentId);
    expect(runningAct.activeCount).toBe(2);
    expect(runningAct.tasks).toHaveLength(1);
    expect(runningAct.tasks[0].id).toBe("task-2");
    expect(runningAct.tasks[0].title).toBe("Run background build");
    expect(runningAct.tasks[0].status).toBe("running");
    expect(runningAct.tasks[0].preview).toBe("step 2 compiling...");

    expect(runningAct.subagents).toHaveLength(2);
    const sa = runningAct.subagents.find((s) => s.conversationId === subA);
    const sb = runningAct.subagents.find((s) => s.conversationId === subB);
    expect(sa.status).toBe("running");
    expect(sa.role).toBe("Code Researcher");
    expect(sa.model).toBe("gemini-4-hydrogen");
    expect(sa.stepCount).toBe(1);
    expect(sb.status).toBe("stopped");

    // Verify FIFO tool matching in subagent detail: first tool got output + completed, second stays running.
    const subDetail = readSubagentDetail(brainRoot, parentId, subA);
    const toolEvents = subDetail.events.filter((e) => e.kind === "tool");
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0].toolName).toBe("read_file");
    expect(toolEvents[0].status).toBe("completed");
    expect(toolEvents[0].output).toContain('"agy-web"');
    expect(toolEvents[1].toolName).toBe("grep_search");
    expect(toolEvents[1].status).toBe("running");

    // Verify failed run_command (outer status DONE) is flagged failed, and prior hasError resets after revival.
    await writeFile(
      path.join(subALogs, "transcript.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          created_at: "2026-12-06T10:00:03Z",
          content: "transient error",
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-06T10:00:04Z",
          content: "<SYSTEM_MESSAGE>\n[Message] sender=parent content=retry please\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:05Z",
          tool_calls: [{ name: "run_command", args: { CommandLine: '"grep foo bar"' } }],
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-06T10:00:06Z",
          content: "Command failed to run: fork/exec /bin/agy: operation not permitted.",
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    const revivedAct = readSessionActivity(brainRoot, parentId);
    const revivedSub = revivedAct.subagents.find((s) => s.conversationId === subA);
    expect(revivedSub.status).toBe("running");
    const revivedDetail = readSubagentDetail(brainRoot, parentId, subA);
    const failedCmdEv = revivedDetail.events.find((e) => e.kind === "tool" && e.toolName === "run_command");
    expect(failedCmdEv.status).toBe("failed");

    expect(() => readSubagentDetail(brainRoot, parentId, otherSub)).toThrow();
    expect(() => readTaskDetail(brainRoot, parentId, "../escape")).toThrow();

    // Now finish both the background task and subagent A via messages/*.json.
    await writeFile(
      path.join(parentMsgs, "msg-task.json"),
      JSON.stringify({
        id: "msg-task",
        sender: `${parentId}/task-2`,
        timestamp: "2026-12-06T10:00:12Z",
        renderDetails: { messageTitle: "Run background build finished" },
        content:
          `Task id "${parentId}/task-2" finished with result:\nDuration: 11s\nCommand exited with code 0.\n\nCommand output:\nALL TESTS GREEN\nLog: file:///tmp/task-2.log`,
      }),
    );
    await writeFile(
      path.join(parentMsgs, "msg-sub.json"),
      JSON.stringify({
        id: "msg-sub",
        sender: subA,
        timestamp: "2026-12-06T10:00:15Z",
        renderDetails: { messageTitle: "Message from Code Researcher (research)" },
        content: "Package name is agy-web.",
      }),
    );
    await writeFile(
      path.join(subALogs, "transcript.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:03Z",
          model: "gemini-4-hydrogen",
          tool_calls: [{ name: "read_file", args: { Path: '"/home/bun/workspace/agy-web/package.json"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-06T10:00:04Z",
          content: "OK",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:15Z",
          content: "Reported package name to parent.",
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    const doneAct = readSessionActivity(brainRoot, parentId);
    expect(doneAct.activeCount).toBe(0);
    expect(doneAct.tasks[0].status).toBe("completed");
    expect(doneAct.tasks[0].exitCode).toBe(0);
    expect(doneAct.tasks[0].durationText).toBe("11s");
    expect(doneAct.tasks[0].preview).toBe("ALL TESTS GREEN");
    const saDone = doneAct.subagents.find((s) => s.conversationId === subA);
    expect(saDone.status).toBe("completed");
    expect(saDone.lastReplyPreview).toBe("Package name is agy-web.");

    const td = readTaskDetail(brainRoot, parentId, "task-2");
    expect(td.log).toContain("step 2 compiling...");
    expect(td.finalResult).toContain("ALL TESTS GREEN");
  } finally {
    await rm(brainRoot, { recursive: true, force: true });
  }
});

test("agy-web serves session activity endpoints and pushes live WebSocket activity_update events", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-activity-e2e-"));
  const mockPath = path.join(dir, "mock-acp.js");
  const brainRoot = path.join(dir, "brain");
  await writeFile(mockPath, MOCK_ACP_SCRIPT, "utf8");

  const sid = "ses_existing";
  const subId = "sub_live_1";
  const parentLogs = path.join(brainRoot, sid, ".system_generated", "logs");
  const parentTasks = path.join(brainRoot, sid, ".system_generated", "tasks");
  const parentMsgs = path.join(brainRoot, sid, ".system_generated", "messages");
  const subLogs = path.join(brainRoot, subId, ".system_generated", "logs");
  await mkdir(parentLogs, { recursive: true });
  await mkdir(parentTasks, { recursive: true });
  await mkdir(parentMsgs, { recursive: true });
  await mkdir(subLogs, { recursive: true });

  await writeFile(
    path.join(parentLogs, "transcript.jsonl"),
    [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T10:00:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"sleep 5"', toolSummary: '"Long job"' } },
          { name: "invoke_subagent", args: { Role: '"Live Helper"', TypeName: '"research"', Prompt: '"Help"' } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-06T10:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-2`,
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T10:00:01Z",
        content: `Created the following subagent:\n{"conversationId": "${subId}"}`,
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  await writeFile(path.join(parentTasks, "task-2.log"), "tick 1\n");

  const inst = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    acpCommand: [process.execPath, mockPath],
    activityPollMs: 60,
  });

  try {
    const base = `http://127.0.0.1:${inst.port}`;

    // Session load includes activity payload directly.
    const sesRes = await fetch(`${base}/api/sessions/${sid}`);
    expect(sesRes.status).toBe(200);
    const sesData = await sesRes.json();
    expect(sesData.activity.activeCount).toBe(2);
    expect(sesData.activity.tasks[0].preview).toBe("tick 1");
    expect(sesData.activity.subagents[0].role).toBe("Live Helper");

    // Direct activity, task detail, and subagent detail endpoints work & enforce boundaries.
    const actRes = await fetch(`${base}/api/sessions/${sid}/activity`);
    expect(actRes.status).toBe(200);
    expect((await actRes.json()).activity.activeCount).toBe(2);

    const taskRes = await fetch(`${base}/api/sessions/${sid}/tasks/task-2`);
    expect(taskRes.status).toBe(200);
    expect((await taskRes.json()).log).toContain("tick 1");

    const subRes = await fetch(`${base}/api/sessions/${sid}/subagents/${subId}`);
    expect(subRes.status).toBe(200);
    expect((await subRes.json()).subagent.status).toBe("running");

    const missingSubRes = await fetch(`${base}/api/sessions/${sid}/subagents/not_a_child`);
    expect(missingSubRes.status).toBe(404);

    // WebSocket receives initial activity_update and subsequent live updates on disk changes.
    const ws = new WebSocket(`ws://127.0.0.1:${inst.port}/ws?sessionId=${sid}`);
    const events = [];
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", sessionId: sid, silent: true }));
        resolve();
      });
      ws.addEventListener("error", reject);
    });
    ws.addEventListener("message", (ev) => {
      try {
        events.push(JSON.parse(String(ev.data)));
      } catch {
        // Ignore.
      }
    });

    const waitForEvent = async (pred, timeoutMs = 2500) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for WS event; got ${events.length} events`);
    };

    const initialEv = await waitForEvent((e) => e.type === "activity_update" && e.activity?.activeCount === 2);
    expect(initialEv.activity.tasks[0].preview).toBe("tick 1");

    // Mutate task log & subagent transcript while subscribed; expect live push.
    await writeFile(path.join(parentTasks, "task-2.log"), "tick 1\ntick 2 progress\n");
    await writeFile(
      path.join(subLogs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T10:00:05Z",
        tool_calls: [{ name: "read_file", args: { Path: '"/tmp/foo.txt"' } }],
      }) + "\n",
    );

    const updatedEv = await waitForEvent(
      (e) =>
        e.type === "activity_update" &&
        e.activity?.tasks?.[0]?.preview === "tick 2 progress" &&
        e.activity?.subagents?.[0]?.stepCount === 1,
    );
    expect(updatedEv.activity.subagents[0].currentActivity).toBe("读取 foo.txt");

    ws.close();
  } finally {
    await inst.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-web URL-ifies live uploaded images, paginates session messages, supports ETag 304, and emits lazy markdown images", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-lazy-"));
  const mockPath = path.join(dir, "mock-acp.js");
  const brainRoot = path.join(dir, "brain");
  const localImgPath = path.join(dir, "chart.png");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);
  await writeFile(localImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));

  // Markdown lazy image rendering mode keeps real URLs out of src until viewport observer loads them
  const lazyHtml = renderMarkdown("![图1](chart.png)\n\n![外链](https://example.com/a.png)", {
    basePath: dir,
    lazyImages: true,
  });
  expect(lazyHtml).toContain(`src="${LAZY_IMAGE_PLACEHOLDER}"`);
  expect(lazyHtml).toContain('data-lazy-src="/api/files/raw?path=chart.png');
  expect(lazyHtml).toContain('data-lazy-src="https://example.com/a.png"');
  expect(lazyHtml).toContain('class="md-inline-img clickable lazy-img"');
  expect(lazyHtml).toContain('decoding="async"');

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    password: "pw",
    acpCommand: ["bun", mockPath],
  });
  const auth = { Authorization: "Basic " + Buffer.from("u:pw").toString("base64") };
  const url = (p) => new URL(p, instance.url);

  try {
    // 1. /api/files/raw supports ETag + 304 Not Modified and invalidates on file change
    const rawUrl = url(`/api/files/raw?path=${encodeURIComponent(localImgPath)}`);
    const raw1 = await fetch(rawUrl, { headers: auth });
    expect(raw1.status).toBe(200);
    const etag1 = raw1.headers.get("etag");
    expect(etag1).toBeTruthy();
    expect(new Uint8Array(await raw1.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));

    const raw304 = await fetch(rawUrl, { headers: { ...auth, "If-None-Match": etag1 } });
    expect(raw304.status).toBe(304);

    await writeFile(localImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09, 0x08, 0x07]));
    const raw2 = await fetch(rawUrl, { headers: { ...auth, "If-None-Match": etag1 } });
    expect(raw2.status).toBe(200);
    expect(raw2.headers.get("etag")).not.toBe(etag1);

    // 2. Create a session and send multiple turns, including an uploaded image
    const created = await (
      await fetch(url("/api/sessions"), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json();
    const sid = created.snapshot.sessionId;

    const wsUrl = url(`/ws?sessionId=${sid}`).toString().replace(/^http/, "ws");
    const ws = new WebSocket(wsUrl, { headers: auth });
    await new Promise((res, rej) => {
      ws.addEventListener("open", res);
      ws.addEventListener("error", rej);
    });
    const waitTurnEnd = () =>
      new Promise((res) => {
        const handler = (ev) => {
          const m = JSON.parse(String(ev.data));
          if (m.type === "turn_end" && m.sessionId === sid) {
            ws.removeEventListener("message", handler);
            res(m);
          }
        };
        ws.addEventListener("message", handler);
      });

    const samplePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x43]);
    const sampleBase64 = samplePngBytes.toString("base64");

    // Turn 1 with an inline image upload -> must be stored as a lightweight media URL (no raw base64 in snapshot)
    const p1 = waitTurnEnd();
    const prompt1 = await (
      await fetch(url(`/api/sessions/${sid}/prompt`), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Turn 1 with image",
          images: [{ mimeType: "image/png", data: sampleBase64 }],
        }),
      })
    ).json();
    await p1;

    expect(prompt1.userItem.images).toHaveLength(1);
    expect(prompt1.userItem.images[0].data).toBeUndefined();
    expect(prompt1.userItem.images[0].url).toMatch(new RegExp(`^/api/sessions/${sid}/media/web_[0-9a-f]+\\.png$`));

    // Fetch stored media URL + check ETag 304
    const mediaUrl = url(prompt1.userItem.images[0].url);
    const mediaRes = await fetch(mediaUrl, { headers: auth });
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/png");
    const mediaEtag = mediaRes.headers.get("etag");
    expect(mediaEtag).toBeTruthy();
    expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(new Uint8Array(samplePngBytes));

    const media304 = await fetch(mediaUrl, { headers: { ...auth, "If-None-Match": mediaEtag } });
    expect(media304.status).toBe(304);

    // Send 3 more turns so total messages = 4 * 3 = 12 (user + thought + assistant per turn)
    for (let i = 2; i <= 4; i++) {
      const p = waitTurnEnd();
      await fetch(url(`/api/sessions/${sid}/prompt`), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ text: `Turn ${i}` }),
      });
      await p;
    }

    // 3. Paginated initial snapshot (?limit=4) returns only the latest 4 items
    const pagedInit = await (await fetch(url(`/api/sessions/${sid}?limit=4`), { headers: auth })).json();
    expect(pagedInit.snapshot.totalMessages).toBe(12);
    expect(pagedInit.snapshot.messages).toHaveLength(4);
    expect(pagedInit.snapshot.startIndex).toBe(8);
    expect(pagedInit.snapshot.hasMore).toBe(true);
    expect(pagedInit.snapshot.messages.at(-1).text).toBe("Echo: Turn 4");

    // 4. Fetch older pages backward via /api/sessions/:id/messages (by index and by messageId)
    const page2 = await (
      await fetch(url(`/api/sessions/${sid}/messages?before=${pagedInit.snapshot.startIndex}&limit=5`), { headers: auth })
    ).json();
    expect(page2.messages).toHaveLength(5);
    expect(page2.startIndex).toBe(3);
    expect(page2.hasMore).toBe(true);

    const oldestFromPage2 = page2.messages[0].id;
    const page3 = await (
      await fetch(url(`/api/sessions/${sid}/messages?before=${encodeURIComponent(oldestFromPage2)}&limit=5`), {
        headers: auth,
      })
    ).json();
    expect(page3.messages).toHaveLength(3);
    expect(page3.startIndex).toBe(0);
    expect(page3.hasMore).toBe(false);
    expect(page3.messages[0].type).toBe("user");
    expect(page3.messages[0].text).toBe("Turn 1 with image");
    expect(page3.messages[0].images[0].data).toBeUndefined();
    expect(page3.messages[0].images[0].url).toBe(prompt1.userItem.images[0].url);

    // 5. Rewind to Turn 1 restores the .web_media image bytes into draft.images cleanly
    const rewound = await (
      await fetch(url(`/api/sessions/${sid}/rewind`), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: page3.messages[0].id }),
      })
    ).json();
    expect(rewound.draft.text).toBe("Turn 1 with image");
    expect(rewound.draft.images).toHaveLength(1);
    expect(rewound.draft.images[0].data).toBe(sampleBase64);

    // 6. Unpaginated GET /api/sessions/:id remains backward-compatible and returns all messages
    const fullSnap = await (await fetch(url(`/api/sessions/${sid}`), { headers: auth })).json();
    expect(fullSnap.snapshot.messages).toHaveLength(12);
    expect(fullSnap.snapshot.startIndex).toBe(0);
    expect(fullSnap.snapshot.hasMore).toBe(false);

    ws.close();
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("session-activity reconciles completed/stale background tasks and subagents without false running states", async () => {
  const brainRoot = await mkdtemp(path.join(os.tmpdir(), "agy-activity-stale-"));
  const sid = "ses_stale_check";
  const subDoneId = "sub_done_late";
  const subRestartedId = "sub_restarted_mid";

  try {
    const logsDir = path.join(brainRoot, sid, ".system_generated", "logs");
    const msgsDir = path.join(brainRoot, sid, ".system_generated", "messages");
    const step4Dir = path.join(brainRoot, sid, ".system_generated", "steps", "4");
    const subDoneLogs = path.join(brainRoot, subDoneId, ".system_generated", "logs");
    const subRestartLogs = path.join(brainRoot, subRestartedId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await mkdir(msgsDir, { recursive: true });
    await mkdir(step4Dir, { recursive: true });
    await mkdir(subDoneLogs, { recursive: true });
    await mkdir(subRestartLogs, { recursive: true });

    const transcript = [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T01:00:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"check-status.sh"', toolSummary: '"Task with still running output"' } },
          { name: "run_command", args: { CommandLine: '"echo via-sysmsg"', toolSummary: '"Task finished via SYSTEM_MESSAGE"' } },
          { name: "run_command", args: { CommandLine: '"echo via-step-output"', toolSummary: '"Task finished via step output"' } },
          { name: "run_command", args: { CommandLine: '"echo via-manage-status"', toolSummary: '"Task finished via manage_task status"' } },
          { name: "schedule", args: { DurationSeconds: "15", Prompt: '"Reminder ping"' } },
          { name: "run_command", args: { CommandLine: '"sleep 999"', toolSummary: '"Orphan before container boot"' } },
          { name: "invoke_subagent", args: { Role: '"Late Finisher"', TypeName: '"research"', Prompt: '"Finish silently"' } },
          { name: "invoke_subagent", args: { Role: '"Mid Restart"', TypeName: '"self"', Prompt: '"Interrupted worker"' } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-2`,
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-3`,
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-4`,
      },
      {
        step_index: 5,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-5`,
      },
      {
        step_index: 6,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-6`,
      },
      {
        step_index: 7,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T01:00:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-7`,
      },
      {
        step_index: 8,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T01:00:02Z",
        content: `Created the following subagent:\n{"conversationId": "${subDoneId}"}`,
      },
      {
        step_index: 9,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T01:00:02Z",
        content: `Created the following subagent:\n{"conversationId": "${subRestartedId}"}`,
      },
      // task-3 finished only inside transcript SYSTEM_MESSAGE (no messages/*.json file)
      {
        step_index: 10,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-10T01:00:20Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T01:00:19Z sender=${sid}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task id "${sid}/task-3" finished with result:\nDuration: 18s\nCommand exited with code 0.\n\nCommand output:\nOK from transcript\n</SYSTEM_MESSAGE>`,
      },
      // task-5 confirmed finished via manage_task(status)
      {
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T01:00:25Z",
        tool_calls: [{ name: "manage_task", args: { Action: '"status"', TaskId: `"${sid}/task-5"` } }],
      },
      {
        step_index: 12,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T01:00:25Z",
        content: "Task Status: completed\nCommand exited with code 0.\n",
      },
      // One-shot timer task-6 fires with custom user prompt (no "finished" text)
      {
        step_index: 13,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-10T01:00:16Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T01:00:16Z sender=${sid}/task-6 priority=MESSAGE_PRIORITY_HIGH content=Reminder ping\n</SYSTEM_MESSAGE>`,
      },
      // A fresh task started AFTER container boot must remain running
      {
        step_index: 14,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T02:05:00Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 60"', toolSummary: '"Fresh post-boot job"' } }],
      },
      {
        step_index: 15,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T02:05:01Z",
        content: `Tool is running as a background task with task id: ${sid}/task-15`,
      },
    ];
    await writeFile(path.join(logsDir, "transcript.jsonl"), transcript.map((e) => JSON.stringify(e)).join("\n") + "\n");

    // task-2 finished with code 0, but stdout mentions "still running" and "notification timeout"
    await writeFile(
      path.join(msgsDir, "msg-task2.json"),
      JSON.stringify({
        id: "msg-task2",
        sender: `${sid}/task-2`,
        timestamp: "2026-12-10T01:00:10Z",
        renderDetails: { messageTitle: "Task with still running output finished" },
        content:
          `Task id "${sid}/task-2" finished with result:\nDuration: 9s\nCommand exited with code 0.\n\nCommand output:\nChecked workers: 0 still running (notification timeout disabled)\n`,
      }),
    );

    // task-4 only has steps/4/output.txt on disk
    await writeFile(path.join(step4Dir, "output.txt"), "Duration: 5s\nCommand exited with code 0.\n\nCommand output:\ndone\n");

    // Subagent 1 replied via send_message, then wrote a final DONE planner turn 30s later with empty text
    await writeFile(
      path.join(msgsDir, "msg-sub1.json"),
      JSON.stringify({
        id: "msg-sub1",
        sender: subDoneId,
        timestamp: "2026-12-10T01:00:15Z",
        renderDetails: { messageTitle: "Message from Late Finisher (research)" },
        content: "All findings reported.",
      }),
    );
    await writeFile(
      path.join(subDoneLogs, "transcript.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T01:00:14Z",
          tool_calls: [{ name: "send_message", args: { Recipient: `"${sid}"`, Message: '"All findings reported."' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-10T01:00:15Z",
          content: `Message sent to ${sid}`,
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T01:00:45Z",
          thinking: "Wrapped up cleanly.",
          content: "",
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    // Subagent 2 sent an interim update, then started another tool that got interrupted by container restart
    await writeFile(
      path.join(msgsDir, "msg-sub2.json"),
      JSON.stringify({
        id: "msg-sub2",
        sender: subRestartedId,
        timestamp: "2026-12-10T01:00:12Z",
        renderDetails: { messageTitle: "Message from Mid Restart (self)" },
        content: "Halfway done, starting heavy compile...",
      }),
    );
    await writeFile(
      path.join(subRestartLogs, "transcript.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T01:00:12Z",
          tool_calls: [{ name: "send_message", args: { Recipient: `"${sid}"`, Message: '"Halfway done"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-10T01:00:12Z",
          content: `Message sent to ${sid}`,
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T01:00:30Z",
          tool_calls: [{ name: "run_command", args: { CommandLine: '"cargo build"' } }],
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    const act = readSessionActivity(brainRoot, sid, { bootTimeIso: "2026-12-10T02:00:00Z" });
    const taskStatus = Object.fromEntries(act.tasks.map((t) => [t.id, t.status]));
    expect(taskStatus).toEqual({
      "task-2": "completed",
      "task-3": "completed",
      "task-4": "completed",
      "task-5": "completed",
      "task-6": "completed",
      "task-7": "stopped",
      "task-15": "running",
    });

    const subStatus = Object.fromEntries(act.subagents.map((s) => [s.conversationId, s.status]));
    expect(subStatus).toEqual({
      [subDoneId]: "completed",
      [subRestartedId]: "stopped",
    });
    expect(act.activeCount).toBe(1);
  } finally {
    await rm(brainRoot, { recursive: true, force: true });
  }
});

function buildSyntheticGif(frames) {
  // Minimal valid 2x2 GIF89a with a 4-color Global Color Table:
  // 0: red (255,0,0), 1: green (0,255,0), 2: blue (0,0,255), 3: white (255,255,255)
  const out = [];
  const pushBytes = (...arr) => out.push(...arr);
  // Header "GIF89a"
  pushBytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
  // Logical screen descriptor: 2x2, GCT flag=1, color res=1, sort=0, size=1 (4 colors) -> 0x91
  pushBytes(2, 0, 2, 0, 0x91, 0, 0);
  // Global color table (4 * 3 bytes)
  pushBytes(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255);

  for (const frame of frames) {
    const delayCs = frame.delayCs ?? 10;
    const disposal = frame.disposal ?? 0;
    const transparentIdx = frame.transparentIdx ?? -1;
    const gcePacked = ((disposal & 0x07) << 2) | (transparentIdx >= 0 ? 1 : 0);
    // Graphic Control Extension
    pushBytes(0x21, 0xf9, 4, gcePacked, delayCs & 0xff, (delayCs >> 8) & 0xff, transparentIdx >= 0 ? transparentIdx : 0, 0);
    // Image Descriptor (full 2x2 frame)
    pushBytes(0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0);
    // LZW min code size = 2 (clear=4, eoi=5, 3-bit codes initially; 6 codes fit in 3 bytes)
    const minCodeSize = 2;
    const codes = [4, ...frame.pixels, 5]; // 6 codes of 3 bits each = 18 bits -> 3 bytes
    let bits = 0;
    let bitLen = 0;
    const sub = [];
    for (const c of codes) {
      bits |= c << bitLen;
      bitLen += 3;
      while (bitLen >= 8) {
        sub.push(bits & 0xff);
        bits >>>= 8;
        bitLen -= 8;
      }
    }
    if (bitLen > 0) sub.push(bits & 0xff);
    pushBytes(minCodeSize, sub.length, ...sub, 0);
  }
  pushBytes(0x3b); // Trailer
  return new Uint8Array(out);
}

test("gif-storyboard decodes multi-frame GIFs with transparency/disposal and skips static GIFs", () => {
  const staticGif = buildSyntheticGif([{ pixels: [0, 0, 0, 0], delayCs: 10 }]);
  expect(isGifBytes(staticGif)).toBe(true);
  expect(parseGifMetadata(staticGif)?.frameCount).toBe(1);
  expect(decodeGifSampledFrames(staticGif)).toBeNull();

  const animatedGif = buildSyntheticGif([
    // Frame 0: all red, keep
    { pixels: [0, 0, 0, 0], delayCs: 20, disposal: 1 },
    // Frame 1: pixel 0 transparent (keeps red from frame 0), pixels 1..3 green, disposal=2 (clear to transparent)
    { pixels: [0, 1, 1, 1], delayCs: 30, disposal: 2, transparentIdx: 0 },
    // Frame 2: pixel 0 transparent (stays transparent after disposal=2), pixels 1..3 blue
    { pixels: [0, 2, 2, 2], delayCs: 50, disposal: 0, transparentIdx: 0 },
  ]);

  const meta = parseGifMetadata(animatedGif);
  expect(meta).toMatchObject({ width: 2, height: 2, frameCount: 3, durationSec: 1 });
  expect(selectKeyframeIndices(232, 9)).toEqual([0, 29, 58, 87, 116, 144, 173, 202, 231]);
  expect(computeStoryboardGrid(9, 408, 330)).toEqual({ cols: 3, rows: 3 });
  expect(computeStoryboardGrid(6, 560, 472)).toEqual({ cols: 3, rows: 2 });

  const decoded = decodeGifSampledFrames(animatedGif, { maxFrames: 9 });
  expect(decoded).not.toBeNull();
  expect(decoded.frames).toHaveLength(3);
  // Frame 0 pixel 0: red
  expect(Array.from(decoded.frames[0].rgba.slice(0, 4))).toEqual([255, 0, 0, 255]);
  // Frame 1 pixel 0 kept red via transparency; pixel 1 painted green
  expect(Array.from(decoded.frames[1].rgba.slice(0, 4))).toEqual([255, 0, 0, 255]);
  expect(Array.from(decoded.frames[1].rgba.slice(4, 8))).toEqual([0, 255, 0, 255]);
  // Frame 2 pixel 0 cleared by previous disposal=2; pixel 1 painted blue
  expect(Array.from(decoded.frames[2].rgba.slice(0, 4))).toEqual([0, 0, 0, 0]);
  expect(Array.from(decoded.frames[2].rgba.slice(4, 8))).toEqual([0, 0, 255, 255]);
});

test("agy-web preserves original animated GIFs across live send, reload, and rewind while forwarding storyboard to ACP", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-gif-"));
  const brainRoot = path.join(dir, "brain");
  const mockPath = path.join(dir, "mock-acp-gif.js");
  const capturedPath = path.join(dir, "captured-prompts.json");

  const mockScript = `
const fs = require("node:fs");
const path = require("node:path");
const dec = new TextDecoder();
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const brainRoot = ${JSON.stringify(brainRoot)};
const capturedPath = ${JSON.stringify(capturedPath)};
const captured = [];
const sessions = new Map();
let seq = 1;

function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "mock-gif", version: "1.0.0" } } });
  }
  if (method === "session/list") {
    return send({ jsonrpc: "2.0", id, result: { sessions: [] } });
  }
  if (method === "session/new") {
    const sid = "ses_gif_" + seq++;
    sessions.set(sid, { history: [] });
    return send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: [] } });
  }
  if (method === "session/close") {
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "session/load") {
    const s = sessions.get(params.sessionId);
    if (s) {
      for (const h of s.history) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: h.role === "user" ? "user_message_chunk" : "agent_message_chunk",
              content: { type: "text", text: h.text },
            },
          },
        });
      }
    }
    return send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const textBlock = blocks.find((b) => b.type === "text")?.text || "";
    const imgBlocks = blocks.filter((b) => b.type === "image");
    captured.push({ text: textBlock, images: imgBlocks.map((b) => ({ mimeType: b.mimeType, len: b.data.length })) });
    fs.writeFileSync(capturedPath, JSON.stringify(captured, null, 2));

    // Simulate agy saving a transcoded static JPG into .user_uploaded and logging transcript.jsonl
    const uploadDir = path.join(brainRoot, sid, ".user_uploaded");
    const logDir = path.join(brainRoot, sid, ".system_generated", "logs");
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    const turnNo = captured.length;
    const uploadedName = "uploaded_media_" + turnNo + ".jpg";
    fs.writeFileSync(path.join(uploadDir, uploadedName), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const userLine = {
      step_index: turnNo * 2 - 1,
      type: "USER_INPUT",
      created_at: "2026-12-12T10:0" + turnNo + ":00.000Z",
      content: "<USER_REQUEST>\\n" + textBlock + "\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\n- " + path.join(uploadDir, uploadedName) + "\\n</ADDITIONAL_METADATA>",
    };
    const replyText = "Got GIF storyboard #" + turnNo;
    const replyLine = {
      step_index: turnNo * 2,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-12T10:0" + turnNo + ":05.000Z",
      content: replyText,
    };
    fs.appendFileSync(path.join(logDir, "transcript.jsonl"), JSON.stringify(userLine) + "\\n" + JSON.stringify(replyLine) + "\\n");

    const s = sessions.get(sid);
    if (s) {
      if (textBlock) s.history.push({ role: "user", text: textBlock });
      s.history.push({ role: "assistant", text: replyText });
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } },
      },
    });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  send({ jsonrpc: "2.0", id, result: {} });
}

process.stdin.on("data", (chunk) => {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) handle(JSON.parse(line));
  }
});
`;
  await writeFile(mockPath, mockScript);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    brainRoot,
    acpCommand: [process.execPath, mockPath],
  });
  const url = (p) => `http://127.0.0.1:${instance.port}${p}`;

  try {
    // Static storyboard module route works
    const modRes = await fetch(url("/gif-storyboard.js"));
    expect(modRes.status).toBe(200);
    expect(modRes.headers.get("content-type")).toContain("application/javascript");

    const gifBytes = buildSyntheticGif([
      { pixels: [0, 0, 0, 0], delayCs: 20 },
      { pixels: [1, 1, 1, 1], delayCs: 20 },
      { pixels: [2, 2, 2, 2], delayCs: 20 },
    ]);
    const gifBase64 = Buffer.from(gifBytes).toString("base64");
    const storyboardBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString("base64");

    const created = await (await fetch(url("/api/sessions"), { method: "POST", body: "{}" })).json();
    const sid = created.snapshot.sessionId;

    // 1. Send image-only animated GIF with storyboard
    const send1 = await (
      await fetch(url(`/api/sessions/${sid}/prompt`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "",
          images: [
            {
              mimeType: "image/gif",
              data: gifBase64,
              modelImage: {
                mimeType: "image/jpeg",
                data: storyboardBase64,
                frameCount: 232,
                sampledCount: 9,
                durationSec: 15.47,
                cols: 3,
                rows: 3,
              },
            },
          ],
        }),
      })
    ).json();

    expect(send1.userItem.text).toBe("");
    expect(send1.userItem.images).toHaveLength(1);
    expect(send1.userItem.images[0].mimeType).toBe("image/gif");
    expect(send1.userItem.images[0].filename.endsWith(".gif")).toBe(true);

    // Original animated GIF bytes are served intact
    const mediaRes = await fetch(url(send1.userItem.images[0].url));
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/gif");
    expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(gifBytes);

    // Wait briefly for turn 1 to settle, then send text + GIF turn 2
    await Bun.sleep(40);
    const send2 = await (
      await fetch(url(`/api/sessions/${sid}/prompt`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "看这个动图",
          images: [
            {
              mimeType: "image/gif",
              data: gifBase64,
              modelImage: {
                mimeType: "image/jpeg",
                data: storyboardBase64,
                frameCount: 40,
                sampledCount: 9,
                durationSec: 3.2,
                cols: 3,
                rows: 3,
              },
            },
          ],
        }),
      })
    ).json();
    expect(send2.userItem.text).toBe("看这个动图");
    await Bun.sleep(40);

    // Verify ACP received the JPEG storyboards + explanation note, NOT raw GIF
    const captured = JSON.parse(await Bun.file(capturedPath).text());
    expect(captured).toHaveLength(2);
    expect(captured[0].images).toEqual([{ mimeType: "image/jpeg", len: storyboardBase64.length }]);
    expect(captured[0].text).toContain("[动图抽帧说明：第 1 张附带图片原为 232 帧（约 15.5 秒）的动态 GIF");
    expect(captured[1].images).toEqual([{ mimeType: "image/jpeg", len: storyboardBase64.length }]);
    expect(captured[1].text).toContain("看这个动图");

    // 2. Force reload from ACP + transcript: NO duplicate user bubbles, metadata stripped, original .gif restored!
    const reloaded = await (await fetch(url(`/api/sessions/${sid}?reload=1`))).json();
    const msgs = reloaded.snapshot.messages;
    expect(msgs.map((m) => [m.type, m.text])).toEqual([
      ["user", ""],
      ["assistant", "Got GIF storyboard #1"],
      ["user", "看这个动图"],
      ["assistant", "Got GIF storyboard #2"],
    ]);
    expect(msgs[0].images).toHaveLength(1);
    expect(msgs[0].images[0].mimeType).toBe("image/gif");
    expect(msgs[0].images[0].filename).toBe(send1.userItem.images[0].filename);
    expect(msgs[0].timestamp).toBe("2026-12-12T10:01:00.000Z");
    expect(msgs[2].images).toHaveLength(1);
    expect(msgs[2].images[0].mimeType).toBe("image/gif");
    expect(msgs[2].timestamp).toBe("2026-12-12T10:02:00.000Z");

    // 3. Rewind onto turn 1 returns original animated GIF in draft.images
    const rewound = await (
      await fetch(url(`/api/sessions/${sid}/rewind`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: msgs[0].id }),
      })
    ).json();
    expect(rewound.draft.text).toBe("");
    expect(rewound.draft.images).toHaveLength(1);
    expect(rewound.draft.images[0].mimeType).toBe("image/gif");
    expect(rewound.draft.images[0].data).toBe(gifBase64);

    // 4. Unit check: normalizeMediaMetaMessages cleanly strips metadata after rewind prefix
    const normalized = normalizeMediaMetaMessages(
      [{ id: "u1", type: "user", text: "<!-- agy-web-media-meta: {\"displayFiles\":[\"web_1.gif\"]} -->\n[动图抽帧说明]\n<!-- /agy-web-media-meta -->\n\n(见附带图片)", images: [] }],
      "ses_test",
    );
    expect(normalized[0].text).toBe("");
    expect(normalized[0].images[0].filename).toBe("web_1.gif");
    expect(normalized[0].images[0].mimeType).toBe("image/gif");

    // 5. Mislabeled image MIME (e.g. JPEG bytes declared as image/gif) is sniffed and corrected before hitting ACP
    const jpegHeader = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const webpHeader = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    expect(detectImageMimeFromBytes(jpegHeader)).toBe("image/jpeg");
    expect(detectImageMimeFromBytes(pngHeader)).toBe("image/png");
    expect(detectImageMimeFromBytes(webpHeader)).toBe("image/webp");
    expect(detectServerImageMime(jpegHeader)).toBe("image/jpeg");
    expect(detectServerImageMime(pngHeader)).toBe("image/png");
    expect(detectServerImageMime(webpHeader)).toBe("image/webp");

    const sendMislabeled = await (
      await fetch(url(`/api/sessions/${sid}/prompt`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "假gif真jpg",
          images: [{ mimeType: "image/gif", data: Buffer.from(jpegHeader).toString("base64") }],
        }),
      })
    ).json();
    expect(sendMislabeled.userItem.images[0].mimeType).toBe("image/jpeg");
    expect(sendMislabeled.userItem.images[0].filename.endsWith(".jpg")).toBe(true);
    await Bun.sleep(40);
    const capturedAfter = JSON.parse(await Bun.file(capturedPath).text());
    expect(capturedAfter).toHaveLength(3);
    expect(capturedAfter[2].images).toEqual([{ mimeType: "image/jpeg", len: Buffer.from(jpegHeader).toString("base64").length }]);
    expect(capturedAfter[2].text).toBe("假gif真jpg");
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});


test("ask_question helpers parse payloads, detect synthetic echoes, validate and format answers", () => {
  // 1. Server + client payload extraction (array and JSON-stringified transcript forms)
  const arrPayload = extractAskQuestionPayload({
    name: "ask_question",
    args: {
      questions: [
        {
          question: "卡片放哪里？",
          options: ["(Recommended) 直接嵌在消息流末尾", "浮在输入框上方"],
          is_multi_select: false,
        },
      ],
    },
  });
  expect(arrPayload).toEqual({
    questions: [
      {
        question: "卡片放哪里？",
        options: ["(Recommended) 直接嵌在消息流末尾", "浮在输入框上方"],
        isMultiSelect: false,
      },
    ],
  });

  const strPayload = extractAskQuestionPayloadFromItem({
    id: "tc_1",
    type: "tool",
    name: "ask_question",
    args: {
      questions: JSON.stringify([
        { question: "选颜色", options: ["Red", "Blue"], is_multi_select: true },
      ]),
    },
  });
  expect(strPayload).toEqual({
    questions: [{ question: "选颜色", options: ["Red", "Blue"], isMultiSelect: true }],
  });

  // 2. Recommended badge parsing
  expect(parseOptionLabel("(Recommended) 直接嵌在消息流末尾")).toEqual({
    label: "直接嵌在消息流末尾",
    recommended: true,
    raw: "(Recommended) 直接嵌在消息流末尾",
  });
  expect(parseOptionLabel("方案 B（推荐）")).toEqual({
    label: "方案 B",
    recommended: true,
    raw: "方案 B（推荐）",
  });
  expect(parseOptionLabel("普通选项")).toEqual({
    label: "普通选项",
    recommended: false,
    raw: "普通选项",
  });

  // 3. Synthetic ACP echo detection (suppress exact echo, keep real prose)
  const msgs = [
    { id: "u1", type: "user", text: "帮我选一下" },
    { id: "t1", type: "tool", name: "ask_question", askQuestion: arrPayload },
    {
      id: "a1",
      type: "assistant",
      text: "\n卡片放哪里？\n- [1] (Recommended) 直接嵌在消息流末尾\n- [2] 浮在输入框上方\n",
      streaming: false,
    },
  ];
  expect(isSyntheticAskQuestionEcho(msgs, 2)).toBe(true);
  expect(getAskQuestionState(msgs, "t1", { running: true })).toEqual({
    active: false,
    answered: false,
    waitingTurnEnd: true,
  });
  expect(getAskQuestionState(msgs, "t1", { running: false })).toEqual({
    active: true,
    answered: false,
    waitingTurnEnd: false,
  });

  const msgsWithExtraProse = [
    ...msgs.slice(0, 2),
    {
      id: "a2",
      type: "assistant",
      text: "卡片放哪里？\n- [1] 直接嵌在消息流末尾\n另外我建议先看下移动端效果。",
      streaming: false,
    },
  ];
  expect(isSyntheticAskQuestionEcho(msgsWithExtraProse, 2)).toBe(false);

  const msgsAnswered = [...msgs, { id: "u2", type: "user", text: "直接嵌在消息流末尾" }];
  expect(getAskQuestionState(msgsAnswered, "t1", { running: false })).toEqual({
    active: false,
    answered: true,
    waitingTurnEnd: false,
  });

  // 4. Draft validation and answer formatting (single + multi + Other)
  const singleDraft = createAskQuestionDraft(arrPayload.questions);
  expect(validateAskQuestionDraft(arrPayload.questions, singleDraft).complete).toBe(false);
  singleDraft[0].selected = [0];
  expect(validateAskQuestionDraft(arrPayload.questions, singleDraft).complete).toBe(true);
  expect(formatAskQuestionAnswer(arrPayload.questions, singleDraft)).toBe("直接嵌在消息流末尾");

  const multiQuestions = [
    { question: "选框架", options: ["(Recommended) Bun", "Node"], isMultiSelect: false },
    { question: "需要哪些特性", options: ["单选", "多选"], isMultiSelect: true },
  ];
  const multiDraft = createAskQuestionDraft(multiQuestions);
  multiDraft[0].selected = [0];
  multiDraft[1].selected = [0, 1];
  multiDraft[1].otherSelected = true;
  multiDraft[1].otherText = "  ";
  expect(validateAskQuestionDraft(multiQuestions, multiDraft).complete).toBe(false);
  multiDraft[1].otherText = "移动端适配";
  expect(validateAskQuestionDraft(multiQuestions, multiDraft).complete).toBe(true);
  expect(formatAskQuestionAnswer(multiQuestions, multiDraft)).toBe(
    "1. 选框架\n回答：Bun\n\n2. 需要哪些特性\n回答：单选；多选；移动端适配",
  );
});

test("agy-web normalizes ask_question tool calls end-to-end and serves /ask-question.js", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-askq-"));
  const mockPath = path.join(dir, "mock-acp-askq.js");
  await writeFile(
    mockPath,
    `
const dec = new TextDecoder();
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turnCount = 0;
const handle = (msg) => {
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "Mock AskQ", version: "1.0" } },
    });
  }
  if (msg.method === "session/list") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
  }
  if (msg.method === "session/new") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "ses_askq", configOptions: [] },
    });
  }
  if (msg.method === "session/prompt") {
    turnCount += 1;
    const sid = msg.params.sessionId;
    if (turnCount === 1) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_ask_1",
            name: "ask_question",
            status: "in_progress",
            title: "Run ask_question",
            rawInput: {
              questions: [
                { question: "What color?", options: ["(Recommended) Red", "Blue"], is_multi_select: false },
              ],
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_ask_1",
            name: "ask_question",
            status: "pending",
            title: "Run ask_question",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\\nWhat color?\\n- [1] (Recommended) Red\\n- [2] Blue\\n" },
          },
        },
      });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    const text = (msg.params.prompt || []).map((p) => p.text || "").join("");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Picked: " + text },
        },
      },
    });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
};
(async () => {
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split("\\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      handle(JSON.parse(line));
    }
  }
})();
`,
  );

  const instance = await startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    acpCommand: ["bun", mockPath],
    log: false,
  });

  try {
    const url = (p) => `http://127.0.0.1:${instance.port}${p}`;

    // Static asset check
    const jsRes = await fetch(url("/ask-question.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");

    // Create session & trigger ask_question
    const created = await (await fetch(url("/api/sessions"), { method: "POST", body: "{}" })).json();
    const sid = created.snapshot.sessionId;
    await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Ask me a color" }),
    });
    await Bun.sleep(60);

    const snap1 = (await (await fetch(url(`/api/sessions/${sid}`))).json()).snapshot;
    const askTool = snap1.messages.find((m) => m.type === "tool" && m.name === "ask_question");
    expect(askTool).toBeTruthy();
    expect(askTool.askQuestion).toEqual({
      questions: [{ question: "What color?", options: ["(Recommended) Red", "Blue"], isMultiSelect: false }],
    });
    const echoIdx = snap1.messages.findIndex((m) => m.type === "assistant");
    expect(echoIdx).toBeGreaterThan(0);
    expect(isSyntheticAskQuestionEcho(snap1.messages, echoIdx)).toBe(true);
    expect(getAskQuestionState(snap1.messages, askTool.id, { running: snap1.running })).toEqual({
      active: true,
      answered: false,
      waitingTurnEnd: false,
    });

    // Submit formatted answer as next prompt
    await fetch(url(`/api/sessions/${sid}/prompt`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Red" }),
    });
    await Bun.sleep(60);

    const snap2 = (await (await fetch(url(`/api/sessions/${sid}`))).json()).snapshot;
    expect(getAskQuestionState(snap2.messages, askTool.id, { running: snap2.running })).toEqual({
      active: false,
      answered: true,
      waitingTurnEnd: false,
    });
    const finalReply = snap2.messages[snap2.messages.length - 1];
    expect(finalReply.type).toBe("assistant");
    expect(finalReply.text).toBe("Picked: Red");
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

// Minimal valid 1x1 PNG & GIF fixtures for sticker tests
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6p8AAAAASUVORK5CYII=";
const TINY_GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

test("memes.js store handles lazy init, auto-discovery, CRUD, validation, and symlink/traversal security", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-web-memes-unit-"));
  const memesDir = path.join(root, ".media", "memes");
  const outsideFile = path.join(root, "secret.png");
  await writeFile(outsideFile, Buffer.from(TINY_PNG_B64, "base64"));

  try {
    expect(resolveMemesDir(root)).toBe(memesDir);
    expect(resolveMemesDir(root, "custom-memes")).toBe(path.join(root, "custom-memes"));
    expect(isValidMemeId("happy_cat-1")).toBe(true);
    expect(isValidMemeId("../evil")).toBe(false);
    expect(isValidMemeId("UpperCase")).toBe(false);
    expect(isValidMemeId("-leading-dash")).toBe(false);

    // Lazy creation: reads on non-existent dir must return empty / null without creating directory
    expect(listMemes(memesDir)).toEqual([]);
    expect(getMemeImage(memesDir, "happy_cat")).toBeNull();
    expect(existsSync(memesDir)).toBe(false);

    // Save with explicit ID creates directory and manifest.json
    const saved1 = saveMeme(memesDir, {
      id: "happy_cat",
      title: "开心猫猫",
      category: "日常",
      tags: ["猫", "开心", "猫"],
      dataBase64: TINY_PNG_B64,
      mimeType: "image/png",
      filename: "cat.png",
    });
    expect(saved1.id).toBe("happy_cat");
    expect(saved1.file).toBe("happy_cat.png");
    expect(saved1.title).toBe("开心猫猫");
    expect(saved1.category).toBe("日常");
    expect(saved1.tags).toEqual(["猫", "开心"]);

    // Duplicate explicit ID must fail with 409
    let dupErr = null;
    try {
      saveMeme(memesDir, {
        id: "happy_cat",
        title: "重复",
        dataBase64: TINY_PNG_B64,
        mimeType: "image/png",
      });
    } catch (err) {
      dupErr = err;
    }
    expect(dupErr?.status).toBe(409);

    // Auto-generated unique slug on omitted ID and collision
    const auto1 = saveMeme(memesDir, {
      title: "Nice Job!",
      dataBase64: TINY_GIF_B64,
      mimeType: "image/gif",
    });
    expect(auto1.id).toBe("nice-job");
    expect(auto1.file).toBe("nice-job.gif");
    expect(auto1.category).toBe(DEFAULT_CATEGORY);

    const auto2 = saveMeme(memesDir, {
      title: "Nice Job!",
      dataBase64: TINY_GIF_B64,
      mimeType: "image/gif",
    });
    expect(auto2.id).toBe("nice-job-2");
    expect(auto2.id).not.toBe(auto1.id);

    // Reject disallowed MIME and invalid image bytes
    let svgErr = null;
    try {
      saveMeme(memesDir, {
        title: "svg",
        dataBase64: Buffer.from("<svg></svg>").toString("base64"),
        mimeType: "image/svg+xml",
      });
    } catch (err) {
      svgErr = err;
    }
    expect(svgErr?.status).toBe(400);

    // Reject oversized upload (> 10MB)
    let bigErr = null;
    try {
      const oversized = Buffer.alloc(MAX_MEME_BYTES + 16, 0);
      Buffer.from(TINY_PNG_B64, "base64").copy(oversized, 0);
      saveMeme(memesDir, {
        title: "huge",
        dataBase64: oversized.toString("base64"),
        mimeType: "image/png",
      });
    } catch (err) {
      bigErr = err;
    }
    expect(bigErr?.status).toBe(413);

    // Auto-discovery for unmanaged files (ASCII + CJK) and escaping symlink rejection
    await writeFile(path.join(memesDir, "wave_hand.png"), Buffer.from(TINY_PNG_B64, "base64"));
    await writeFile(path.join(memesDir, "哭哭.png"), Buffer.from(TINY_PNG_B64, "base64"));
    await symlink(outsideFile, path.join(memesDir, "escaped.png"));

    // Add a missing file entry + a traversal entry directly into manifest.json to verify safe skipping
    const manifestPath = path.join(memesDir, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    manifest.memes.push(
      { id: "ghost_meme", file: "does-not-exist.png", title: "Ghost", category: "测试", tags: [], createdAt: "" },
      { id: "evil_link", file: "../secret.png", title: "Evil", category: "测试", tags: [], createdAt: "" },
    );
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const listed = listMemes(memesDir);
    const ids = listed.map((m) => m.id);
    expect(ids).toContain("happy_cat");
    expect(ids).toContain("nice-job");
    expect(ids).toContain("nice-job-2");
    expect(ids).toContain("wave_hand");
    expect(ids).not.toContain("escaped");
    expect(ids).not.toContain("ghost_meme");
    expect(ids).not.toContain("evil_link");

    const cjkDiscovered = listed.find((m) => m.file === "哭哭.png");
    expect(cjkDiscovered).toBeTruthy();
    expect(isValidMemeId(cjkDiscovered.id)).toBe(true);
    expect(cjkDiscovered.title).toBe("哭哭");
    expect(cjkDiscovered.category).toBe(DEFAULT_CATEGORY);

    expect(getMemeImage(memesDir, "../secret")).toBeNull();
    expect(getMemeImage(memesDir, "evil_link")).toBeNull();
    expect(getMemeImage(memesDir, "escaped")).toBeNull();

    const imgInfo = getMemeImage(memesDir, "happy_cat");
    expect(imgInfo?.mimeType).toBe("image/png");
    expect(imgInfo?.etag).toMatch(/^W\/"\d+-\d+"$/);

    // Update metadata (including auto-discovered sticker)
    const patched = updateMeme(memesDir, "wave_hand", {
      title: "挥手打招呼",
      category: "问候",
      tags: ["你好", "hi"],
    });
    expect(patched.title).toBe("挥手打招呼");
    expect(patched.category).toBe("问候");
    expect(patched.tags).toEqual(["你好", "hi"]);

    // Delete meme removes both file and manifest entry
    const del = deleteMeme(memesDir, "happy_cat");
    expect(del).toEqual({ deleted: "happy_cat" });
    expect(getMemeImage(memesDir, "happy_cat")).toBeNull();
    expect(listMemes(memesDir).some((m) => m.id === "happy_cat")).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function stripQuotedAttrValues(html) {
  return html.replace(/="[^"]*"/g, '=""');
}

test("agy-web /api/memes HTTP endpoints support list, upload, ETag 304 image serve, patch, delete, and traversal rejection", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-web-memes-http-"));
  const customMemesDir = path.join(dir, "custom-stickers");
  const mockPath = path.join(dir, "mock-acp.js");
  await writeFile(mockPath, MOCK_ACP_SCRIPT);

  const instance = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    memesDir: customMemesDir,
    acpCommand: ["bun", mockPath],
  });

  const url = (p) => new URL(p, instance.url);

  try {
    // Static /memes-ui.js is registered and served with CSP headers
    const uiRes = await fetch(url("/memes-ui.js"));
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("application/javascript");
    expect(uiRes.headers.get("content-security-policy")).toContain("script-src 'self'");

    // Empty list before directory exists (does not create directory)
    const list0Res = await fetch(url("/api/memes"));
    expect(list0Res.status).toBe(200);
    const list0 = await list0Res.json();
    expect(list0).toEqual({ memes: [], dir: customMemesDir });
    expect(existsSync(customMemesDir)).toBe(false);

    // Upload sticker via POST /api/memes
    const uploadRes = await fetch(url("/api/memes"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "cheer_cat",
        title: "加油猫猫",
        category: "鼓励",
        tags: ["加油", "猫"],
        dataBase64: TINY_PNG_B64,
        mimeType: "image/png",
        filename: "cheer.png",
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = await uploadRes.json();
    expect(uploaded.meme.id).toBe("cheer_cat");
    expect(uploaded.meme.url).toBe("/api/memes/cheer_cat/image");

    // Duplicate ID returns 409
    const dupRes = await fetch(url("/api/memes"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "cheer_cat",
        title: "重复",
        dataBase64: TINY_PNG_B64,
        mimeType: "image/png",
      }),
    });
    expect(dupRes.status).toBe(409);

    // GET /api/memes returns uploaded item with url
    const list1 = await (await fetch(url("/api/memes"))).json();
    expect(list1.memes).toHaveLength(1);
    expect(list1.memes[0].url).toBe("/api/memes/cheer_cat/image");

    // GET /api/memes/:id/image returns bytes, ETag, Cache-Control, and BASE_HEADERS
    const imgRes = await fetch(url("/api/memes/cheer_cat/image"));
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(imgRes.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = imgRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const imgBytes = Buffer.from(await imgRes.arrayBuffer());
    expect(imgBytes.equals(Buffer.from(TINY_PNG_B64, "base64"))).toBe(true);

    // Conditional request with If-None-Match returns 304
    const notModRes = await fetch(url("/api/memes/cheer_cat/image"), {
      headers: { "If-None-Match": etag },
    });
    expect(notModRes.status).toBe(304);

    // Path traversal & invalid IDs rejected
    expect((await fetch(url("/api/memes/..%2F..%2Fetc%2Fpasswd/image"))).status).toBe(400);
    expect((await fetch(url("/api/memes/INVALID_ID/image"))).status).toBe(400);
    expect((await fetch(url("/api/memes/nonexistent_id/image"))).status).toBe(404);
    expect((await fetch(url("/api/memes/..%2Fsecret"), { method: "DELETE" })).status).toBe(400);

    // PATCH /api/memes/:id updates metadata
    const patchRes = await fetch(url("/api/memes/cheer_cat"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "超棒猫猫", category: "夸夸", tags: ["棒"] }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.meme.title).toBe("超棒猫猫");
    expect(patched.meme.category).toBe("夸夸");
    expect(patched.meme.tags).toEqual(["棒"]);

    // DELETE /api/memes/:id removes meme
    const delRes = await fetch(url("/api/memes/cheer_cat"), { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: "cheer_cat" });
    expect((await fetch(url("/api/memes/cheer_cat/image"))).status).toBe(404);
  } finally {
    await instance.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("markdown.js renders [meme:...] shortcodes safely outside code and escapes XSS", () => {
  // Basic standalone sticker
  const basic = renderMarkdown("[meme:happy_cat]");
  expect(basic).toContain('<p class="meme-sticker-row">');
  expect(basic).toContain('class="meme-sticker"');
  expect(basic).toContain('data-meme-id="happy_cat"');
  expect(basic).toContain('src="/api/memes/happy_cat/image"');
  expect(basic).toContain('alt="happy_cat"');
  expect(basic).toContain('loading="lazy"');
  expect(basic).toContain('<span class="meme-sticker-fallback">[meme:happy_cat]</span>');
  expect(basic).not.toContain("onerror=");
  expect(basic).not.toContain("onclick=");

  // With custom label and surrounding text
  const labeled = renderMarkdown("好耶 [meme:happy_cat|开心猫猫]！");
  expect(labeled).not.toContain("meme-sticker-row");
  expect(labeled).toContain('alt="开心猫猫"');
  expect(labeled).toContain("好耶 ");

  // Ignored inside inline code and fenced code blocks
  const inlineCode = renderMarkdown("用 `[meme:happy_cat]` 发送，真正发送：[meme:real_cat|真猫]");
  expect(inlineCode).toContain("<code>[meme:happy_cat]</code>");
  expect(inlineCode).toContain('data-meme-id="real_cat"');
  expect(inlineCode).not.toContain('data-meme-id="happy_cat"');

  const fencedCode = renderMarkdown("```md\n[meme:inside_fence|不应渲染]\n```\n\n[meme:outside_fence]");
  expect(fencedCode.replace(/<[^>]+>/g, "")).toContain("[meme:inside_fence|不应渲染]");
  expect(fencedCode).not.toContain('data-meme-id="inside_fence"');
  expect(fencedCode).toContain('data-meme-id="outside_fence"');

  // Invalid IDs are left untouched
  const invalid = renderMarkdown("[meme:../etc/passwd] [meme:UPPER_CASE]");
  expect(invalid).not.toContain("meme-sticker");
  expect(invalid).toContain("[meme:../etc/passwd]");

  // XSS attempts in label are safely escaped inside alt="..." and have no executable attributes
  const xss = renderMarkdown('[meme:cat_1|" onerror="alert(1)" onclick="alert(2)<script>alert(3)</script>]');
  expect(xss).toContain('data-meme-id="cat_1"');
  expect(xss).toContain('alt="&quot; onerror=&quot;alert(1)&quot; onclick=&quot;alert(2)&lt;script&gt;alert(3)&lt;/script&gt;"');
  expect(xss).not.toContain("<script>");
  const strippedAttrs = stripQuotedAttrValues(xss);
  expect(strippedAttrs).not.toMatch(/\sonerror\s*=/i);
  expect(strippedAttrs).not.toMatch(/\sonclick\s*=/i);

  // User text renderer escapes surrounding HTML and detects sticker-only messages
  const userMixed = renderUserTextWithMemes('<img src=x onerror=alert(1)> 哈哈 [meme:cat_1|猫猫]');
  expect(userMixed.hasMemes).toBe(true);
  expect(userMixed.isStickerOnly).toBe(false);
  expect(userMixed.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(userMixed.html).toContain('data-meme-id="cat_1"');

  const userOnly = renderUserTextWithMemes("  [meme:cat_1|猫猫]  ");
  expect(userOnly.hasMemes).toBe(true);
  expect(userOnly.isStickerOnly).toBe(true);
});

test("markdown code blocks omit DOMPurify-fragile data-copy attribute and preserve verbatim code", async () => {
  const trickyCode = [
    "<!-- comment -->",
    "flowchart LR",
    "  A[Start] --> B[End]",
    "<script>if (arr[i]>0) alert(\"a & b\");</script>",
    "<style>a > b {}</style>",
  ].join("\n");
  const html = renderMarkdown("```html\n" + trickyCode + "\n```");
  expect(html).toContain('<button class="copy-code-btn" type="button">复制</button>');
  expect(html).not.toContain("data-copy=");

  const match = html.match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/);
  expect(match).not.toBeNull();
  const decoded = match[1]
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, "&");
  expect(decoded).toBe(trickyCode);

  // Verify app.js routes all clipboard writes through copyTextToClipboard with execCommand fallback.
  const appSource = await Bun.file(path.join(import.meta.dir, "..", "agy-web", "public", "app.js")).text();
  const directClipboardCalls = appSource.match(/navigator\.clipboard\.writeText\s*\(/g) || [];
  expect(directClipboardCalls.length).toBe(1);
  expect(appSource).toContain("function fallbackCopyText(");
  expect(appSource).toContain("function resolveCopyButtonText(");
});

test("computeImageResizeDimensions preserves readability on tall screenshots while capping normal photos", () => {
  const normalPhoto = computeImageResizeDimensions(4000, 3000);
  expect(normalPhoto.isLongImage).toBe(false);
  expect(normalPhoto.width).toBe(1600);
  expect(normalPhoto.height).toBe(1200);

  const phoneShot = computeImageResizeDimensions(1170, 2532);
  expect(phoneShot.isLongImage).toBe(false);
  expect(phoneShot.height).toBe(1600);
  expect(phoneShot.width).toBeGreaterThanOrEqual(730);

  const tallZhihu = computeImageResizeDimensions(1080, 6000);
  expect(tallZhihu.isLongImage).toBe(true);
  expect(tallZhihu.width).toBe(720);
  expect(tallZhihu.height).toBe(4000);

  const ultraTall = computeImageResizeDimensions(1080, 15000);
  expect(ultraTall.isLongImage).toBe(true);
  expect(ultraTall.height).toBe(8192);
  expect(ultraTall.width).toBeGreaterThanOrEqual(580);

  const narrowLong = computeImageResizeDimensions(600, 4000);
  expect(narrowLong.isLongImage).toBe(true);
  expect(narrowLong.width).toBe(600);
  expect(narrowLong.height).toBe(4000);
});

test("workspace file upload tags format, extract, and coexist with meme shortcodes", () => {
  expect(formatFileBytes(0)).toBe("0 B");
  expect(formatFileBytes(512)).toBe("512 B");
  expect(formatFileBytes(14336)).toBe("14 KB");
  expect(formatFileBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");

  const combined = formatPromptWithUploadedFiles("帮我迁进 Folia Neo [meme:cat_1|猫猫]", [
    { relativePath: ".uploads/测度论_(GTM_282).tex", size: 14336 },
    { relativePath: ".uploads/notes.md", size: 2048 },
  ]);
  expect(combined).toBe(
    "[file:.uploads/测度论_(GTM_282).tex|14 KB]\n[file:.uploads/notes.md|2 KB]\n帮我迁进 Folia Neo [meme:cat_1|猫猫]",
  );

  const parts = renderUserMessageParts(combined);
  expect(parts.files).toEqual([
    { path: ".uploads/测度论_(GTM_282).tex", name: "测度论_(GTM_282).tex", sizeLabel: "14 KB" },
    { path: ".uploads/notes.md", name: "notes.md", sizeLabel: "2 KB" },
  ]);
  expect(parts.text).toBe("帮我迁进 Folia Neo [meme:cat_1|猫猫]");
  expect(parts.hasMemes).toBe(true);
  expect(parts.isStickerOnly).toBe(false);

  const fileOnly = extractFileAttachmentsFromText("[file:.uploads/archive.zip|3.2 MB]");
  expect(fileOnly.files).toHaveLength(1);
  expect(fileOnly.remainingText).toBe("");

  const androidAccept = resolveWorkspaceFileInputAccept(
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/134.0.0.0 Mobile Safari/537.36",
  );
  expect(androidAccept).toContain("application/octet-stream");
  expect(androidAccept).not.toContain("image/*");
  expect(androidAccept).not.toContain("video/*");
  expect(resolveWorkspaceFileInputAccept("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36")).toBe("");
});

test("sanitizeUploadFilename and saveUploadedFiles preserve lossless bytes and guard security boundaries", async () => {
  expect(sanitizeUploadFilename("测度论习题_(GTM_282).tex")).toBe("测度论习题_(GTM_282).tex");
  expect(sanitizeUploadFilename("../../etc/passwd")).toBe("passwd");
  expect(sanitizeUploadFilename("C:\\Users\\test\\.env")).toBe("env");
  expect(sanitizeUploadFilename("[weird|name].md")).toBe("_weird_name_.md");
  expect(sanitizeUploadFilename("...")).toBe("upload");

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "agy-web-uploads-"));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), "agy-web-outside-"));
  try {
    const texBytes = new TextEncoder().encode("\\section{测度论}\n$T^{-1}(B) = t + B$\n");
    const first = await saveUploadedFiles(
      [{ name: "gtm282.tex", type: "text/x-tex", size: texBytes.byteLength, arrayBuffer: async () => texBytes.buffer }],
      { defaultCwd: tmpRoot },
    );
    expect(first.relativeDir).toBe(".uploads");
    expect(first.files).toHaveLength(1);
    expect(first.files[0].relativePath).toBe(".uploads/gtm282.tex");
    expect(await Bun.file(first.files[0].path).text()).toBe("\\section{测度论}\n$T^{-1}(B) = t + B$\n");

    // Uploading same filename must auto-increment instead of overwriting.
    const secondBytes = new TextEncoder().encode("second version");
    const second = await saveUploadedFiles(
      [{ name: "gtm282.tex", size: secondBytes.byteLength, arrayBuffer: async () => secondBytes.buffer }],
      { defaultCwd: tmpRoot },
    );
    expect(second.files[0].name).toBe("gtm282-2.tex");
    expect(await Bun.file(first.files[0].path).text()).toBe("\\section{测度论}\n$T^{-1}(B) = t + B$\n");
    expect(await Bun.file(second.files[0].path).text()).toBe("second version");

    // Reject oversized file.
    await expect(
      saveUploadedFiles(
        [{ name: "huge.bin", size: 2048, arrayBuffer: async () => new Uint8Array(2048).buffer }],
        { defaultCwd: tmpRoot, maxFileBytes: 1024 },
      ),
    ).rejects.toMatchObject({ status: 413 });

    // Reject symlinked .uploads escaping workspace.
    const symlinkWs = await mkdtemp(path.join(os.tmpdir(), "agy-web-symlink-ws-"));
    try {
      await symlink(outsideDir, path.join(symlinkWs, ".uploads"));
      await expect(
        saveUploadedFiles(
          [{ name: "escape.txt", size: 2, arrayBuffer: async () => new Uint8Array([65, 66]).buffer }],
          { defaultCwd: symlinkWs },
        ),
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      await rm(symlinkWs, { recursive: true, force: true });
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("HTTP /api/files/upload saves arbitrary lossless files to workspace .uploads and serves separated UI", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-web-upload-http-"));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), "agy-web-upload-outside-"));
  const mockScriptPath = path.join(tmpDir, "mock-acp.js");
  await writeFile(mockScriptPath, MOCK_ACP_SCRIPT, "utf8");

  const inst = startAgyWeb({
    host: "127.0.0.1",
    port: 0,
    cwd: tmpDir,
    brainRoot: path.join(tmpDir, "brain"),
    restrictToRoots: true,
    acpCommand: ["bun", mockScriptPath],
  });

  try {
    // Single attach menu button opens separated image vs file inputs and static upload-helpers.js is served.
    const htmlRes = await fetch(`${inst.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('id="image-input" type="file" accept="image/*"');
    expect(html).toContain('id="file-input" type="file" multiple hidden');
    expect(html).toContain('id="attach-menu"');
    expect(html).toContain('id="attach-image-opt"');
    expect(html).toContain('id="attach-file-opt"');
    expect(html).not.toContain('id="attach-file-btn"');

    const helperRes = await fetch(`${inst.url}/upload-helpers.js`);
    expect(helperRes.status).toBe(200);
    expect(await helperRes.text()).toContain("computeImageResizeDimensions");

    // Multipart upload of LaTeX + lossless raw PNG bytes.
    const rawPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const form = new FormData();
    form.append("cwd", tmpDir);
    form.append("files", new File(["\\begin{theorem}GTM 282\\end{theorem}\n"], "测度论.tex", { type: "text/x-tex" }));
    form.append("files", new File([rawPng], "long-shot.png", { type: "image/png" }));

    const uploadRes = await fetch(`${inst.url}/api/files/upload`, {
      method: "POST",
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const body = await uploadRes.json();
    expect(body.relativeDir).toBe(".uploads");
    expect(body.files).toHaveLength(2);
    expect(body.files[0].relativePath).toBe(".uploads/测度论.tex");
    expect(body.files[1].relativePath).toBe(".uploads/long-shot.png");

    // Verify lossless PNG bytes and readable .tex preview via /api/files/read.
    const storedPng = new Uint8Array(await Bun.file(body.files[1].path).arrayBuffer());
    expect(Array.from(storedPng)).toEqual(Array.from(rawPng));

    const readRes = await fetch(
      `${inst.url}/api/files/read?path=${encodeURIComponent(body.files[0].relativePath)}`,
    );
    expect(readRes.status).toBe(200);
    const readData = await readRes.json();
    expect(readData.kind).toBe("text");
    expect(readData.language).toBe("latex");
    expect(readData.content).toContain("GTM 282");

    // Reject upload targeting outside workspace when restrictToRoots=true.
    const badForm = new FormData();
    badForm.append("cwd", outsideDir);
    badForm.append("files", new File(["nope"], "nope.txt"));
    const badRes = await fetch(`${inst.url}/api/files/upload`, {
      method: "POST",
      body: badForm,
    });
    expect(badRes.status).toBe(403);
  } finally {
    await inst.stop(true);
    await rm(tmpDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});
