import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExternalMemoryStore } from "./policy.js";
import { importMarkdown } from "../memory-plugin/transfer.js";
import { Database } from "bun:sqlite";
import { upgradeSync, syncStatus } from "../memory-plugin/upgrade.js";
import { SQLiteMemoryStore } from "../memory-plugin/sqlite.js";

const launcher = path.resolve(import.meta.dir, "../../..", "memory-mcp.sh");
const directories = [];
const clients = [];
test("stdio updates only selected section with revision checks", async () => {
  const root = await fixture();
  await writeFile(path.join(root, ".sessions/MEMORY.md"), "# Memory\n## First\nold\n## Last\nkeep\n");
  await importMarkdown({ root, source: root });
  const { client } = await connect(root);
  const read = (await result(client, "read", { name: "MEMORY.md", section: "First" })).results[0];
  const input = { section: "First", content: "## First\nnew", expectedRevision: read.revision };
  await result(client, "update", input);
  expect((await result(client, "read", { name: "MEMORY.md" })).results[0].text).toBe("# Memory\n## First\nnew\n\n## Last\nkeep\n");
  await denied(client, "update", input);
  const { client: readonly } = await connect(root, ["--read-only"]);
  await denied(readonly, "update", input);
});
const record = { topic: "mcp-test", goal: "Share memory", conclusion: "Saved", details: "中文 discussion", requestId: "stable-request" };
for (const schema of [1, 2]) test(`SQLite v${schema} stdio persistence, retries, sections and read-only scope policy`, async () => {
  const root = await fixture();
  if (schema === 2) {
    await new SQLiteMemoryStore(root).init("shared");
    await upgradeSync({ root });
  }
  const { client } = await connect(root, ["--backend", "sqlite"]);
  const initial = (await result(client, "read", { name: "MEMORY.md" })).results[0];
  expect(initial.text).toBe(""); // Synthetic Markdown fixture is never imported.
  const saved = await result(client, "record", record);
  expect(saved.logicalPath).toBe(`.sessions/${saved.name}`);
  expect(saved).not.toHaveProperty("path");
  expect(await result(client, "record", record)).toEqual(saved);
  await denied(client, "record", { ...record, details: "changed" });
  await result(client, "update", { content: "# Memory\n## Detail\nold\n## Last\nkeep", expectedRevision: initial.revision });
  const selected = (await result(client, "read", { name: "MEMORY.md", section: "Detail" })).results[0];
  await result(client, "update", { section: "Detail", content: "## Detail\nnew", expectedRevision: selected.revision });
  await denied(client, "update", { content: "stale", expectedRevision: initial.revision });
  const { client: readonly } = await connect(root, ["--backend", "sqlite", "--read-only"]);
  expect((await readonly.listTools()).tools.map((t) => t.name)).toEqual(["memory_recall", "memory_search", "memory_read"]);
  expect((await result(readonly, "search", { query: "中文" })).results[0].name).toBe(saved.name);
  expect((await result(readonly, "recall")).spaces[0].recent).toHaveLength(1);
  await denied(readonly, "record", record);
  await denied(readonly, "read", { name: "MEMORY.md", scope: "private" });
  await denied(client, "update", { content: "malformed", expectedRevision: "bad" });
  if (schema === 2) expect((await syncStatus({ root })).pending).toBe(3);
  expect(await readFile(path.join(root, ".sessions/MEMORY.md"), "utf8")).toContain("shared-marker");
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "memory-mcp-test-"));
  directories.push(root);
  await mkdir(path.join(root, ".sessions/casual"), { recursive: true });
  await writeFile(path.join(root, ".sessions/MEMORY.md"), "# Shared\nshared-marker\n");
  await writeFile(path.join(root, ".sessions/casual/MEMORY.md"), "# Private\nprivate-marker\n");
  return root;
}
async function connect(root, args = [], env = {}) {
  const client = new Client({ name: "memory-integration-test", version: "1.0.0" });
  clients.push(client);
  const transport = new StdioClientTransport({
    command: launcher, args, cwd: os.tmpdir(),
    env: { PATH: process.env.PATH, MEMORY_ROOT: root, ...env }, stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (data) => { diagnostics += data; });
  await client.connect(transport);
  expect(client.getServerVersion().name).toBe("workspace-memory");
  return { client, diagnostics: () => diagnostics };
}
const call = (client, name, args = {}) => client.callTool({ name: `memory_${name}`, arguments: args });
async function result(client, name, args) {
  const response = await call(client, name, args);
  expect(response.isError).not.toBe(true);
  const value = JSON.parse(response.content[0].text);
  expect(response.structuredContent).toEqual(value);
  return value;
}
async function denied(client, name, args) {
  // Unknown/hidden tools may be rejected at the protocol level, while validation
  // and operation errors may be CallToolResult.isError, depending on SDK era.
  let response;
  try { response = await call(client, name, args); }
  catch (error) { expect(error.message).toMatch(/tool|scope|input|argument|valid/i); return; }
  expect(response.isError).toBe(true);
}
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true });
});

test("stdio initialize/list/call defaults to shared and cannot expose private data", async () => {
  const root = await fixture();
  await importMarkdown({ root, source: root, scope: "both" });
  const { client, diagnostics } = await connect(root);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    "memory_recall", "memory_search", "memory_read", "memory_record", "memory_topic_upsert", "memory_update", "memory_delete",
  ]);
  expect(tools.find((tool) => tool.name === "memory_delete").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(JSON.stringify(await result(client, "recall"))).not.toContain("private-marker");
  expect((await result(client, "search", { query: "private-marker" })).matches).toBe(0);
  expect((await result(client, "read", { name: "MEMORY.md" })).results).toHaveLength(1);
  const card = await result(client, "topic_upsert", { slug: "kit", title: "Kit", summary: "Packing list", content: "# Kit\n## One\na\n## Two\nb" });
  const updated = await result(client, "update", { name: card.name, expectedRevision: card.revision, edits: [
    { section: "One", content: "## One\nfirst" }, { section: "Two", content: "## Two\nsecond" },
  ] });
  expect((await result(client, "read", { name: card.name })).results[0]).toMatchObject({ revision: updated.revision, text: "# Kit\n## One\nfirst\n\n## Two\nsecond\n\n" });
  for (const scope of ["private", "both"]) {
    for (const [name, input] of [["recall", {}], ["search", { query: "private-marker" }], ["read", { name: "MEMORY.md" }], ["record", record]]) {
      const response = await call(client, name, { ...input, scope });
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response)).not.toContain("private-marker");
    }
  }
  await denied(client, "read", { name: ".sessions/casual/MEMORY.md" });
  await denied(client, "recall", { agent: "casual" });
  expect(await readFile(path.join(root, ".sessions/casual/MEMORY.md"), "utf8")).toContain("private-marker");
  expect(await readdir(path.join(root, ".sessions/casual"))).toEqual(["MEMORY.md"]);
  expect(diagnostics()).toBe("");
});

test("stdio exposes section schema and progressive recall with full-file revisions", async () => {
  const root = await fixture();
  await writeFile(path.join(root, ".sessions/MEMORY.md"), "# Memory\n## Summary\nbrief\n## Detail\nsecret-detail\n### Child\nnested\n## End\nstop\n");
  await importMarkdown({ root, source: root });
  const { client } = await connect(root);
  const schema = (await client.listTools()).tools.find((tool) => tool.name === "memory_read").inputSchema;
  expect(schema.properties.section.type).toBe("string");
  const memory = (await result(client, "recall")).spaces[0].memory;
  expect(memory.text).toContain("brief");
  expect(memory.text).not.toContain("secret-detail");
  const whole = (await result(client, "read", { name: "MEMORY.md" })).results[0];
  const selected = (await result(client, "read", { name: "MEMORY.md", section: "Detail" })).results[0];
  expect(selected.text).toContain("nested");
  expect(selected.text).not.toContain("stop");
  expect(selected.revision).toBe(whole.revision);
  const page = (await result(client, "read", { name: "MEMORY.md", section: "Detail", offset: 4, limit: 5 })).results[0];
  expect(page.text).toBe(selected.text.slice(4, 9));
  expect(page.total).toBe(selected.total);
  await denied(client, "read", { name: "MEMORY.md", section: "missing" });
  await denied(client, "read", { name: "INDEX.md", section: "Memory index" });
});

test("records retry across renamed dates, reject changed retries, page reads and enforce revisions", async () => {
  const root = await fixture();
  const { client } = await connect(root);
  const saved = await result(client, "record", record);
  const db = new Database(path.join(root, ".memory-db/shared.sqlite"));
  db.query("UPDATE documents SET name = ? WHERE name = ?").run("2000-01-01-renamed.md", saved.name);
  db.close();
  const retry = await result(client, "record", record);
  expect(retry.id).toBe(saved.id);
  expect(retry.name).toBe("2000-01-01-renamed.md");
  await denied(client, "record", { ...record, details: "changed" });
  const page = (await result(client, "read", { name: retry.name, offset: 5, limit: 7 })).results[0];
  expect(page.text).toHaveLength(7);
  expect(page.truncated).toBe(true);
  expect(page.offset).toBe(5);
  const before = (await result(client, "read", { name: "MEMORY.md" })).results[0];
  const input = { content: "# Shared\nMerged preference", expectedRevision: before.revision };
  await result(client, "update", input);
  const raw = (await result(client, "read", { name: "MEMORY.md" })).results[0];
  await denied(client, "update", input);
  expect((await result(client, "read", { name: "MEMORY.md" })).results[0]).toEqual(raw);
  expect((await result(client, "read", { name: "MEMORY.md" })).results[0].metadata.type).toBe("long_term");
});

test("private/both opt-in, explicit write scope, and root flag overrides environment", async () => {
  const root = await fixture();
  await importMarkdown({ root, source: root, scope: "both" });
  const other = await fixture();
  const { client: privateClient } = await connect(other, ["--root", root, "--space=private"]);
  expect((await result(privateClient, "recall")).spaces.map((s) => s.scope)).toEqual(["private"]);
  expect((await result(privateClient, "record", record)).scope).toBe("private");
  await denied(privateClient, "record", { ...record, scope: "shared" });
  await denied(privateClient, "recall", { scope: "shared" });
  expect(await readdir(path.join(other, ".sessions/casual"))).toEqual(["MEMORY.md"]);
  const { client } = await connect(root, ["--space", "both"]);
  expect((await result(client, "recall")).spaces).toHaveLength(2);
  expect((await result(client, "search", { query: "private-marker" })).results[0].scope).toBe("private");
  await denied(client, "record", record);
  await denied(client, "record", { ...record, scope: "both" });
  for (const scope of ["shared", "private"]) expect((await result(client, "record", { ...record, scope })).scope).toBe(scope);
});

test("stdio edits and deletes a single session with the same scope and current revision", async () => {
  const root = await fixture();
  const { client } = await connect(root, ["--space=both"]);
  const scope = "private";
  const { name, revision, id } = await result(client, "record", { ...record, scope });
  const edit = { name, expectedRevision: revision, content: "## Details\nedited MCP body", section: "Details" };
  await denied(client, "update", edit);
  const edited = await result(client, "update", { ...edit, scope });
  await denied(client, "record", { ...record, scope });
  const deletion = { scope, name, expectedRevision: edited.revision };
  await denied(client, "delete", deletion); // v1
  await upgradeSync({ root, scope });
  await denied(client, "delete", { name, expectedRevision: edited.revision });
  await denied(client, "delete", { ...deletion, scope: "both" });
  await denied(client, "delete", { ...deletion, expectedRevision: revision });
  expect((await result(client, "search", { query: "edited MCP body" })).matches).toBe(1);
  const { client: shared } = await connect(root);
  await denied(shared, "delete", deletion);
  expect(await result(client, "delete", deletion)).toMatchObject({ scope, name, id, deleted: true });
  await denied(client, "delete", deletion);
  await denied(client, "record", { ...record, scope });
  expect((await result(client, "search", { query: "edited MCP body" })).matches).toBe(0);
});

test("read-only hides writes and denies direct calls and store mutations", async () => {
  const root = await fixture();
  const { client } = await connect(root, ["--read-only", "--space=both"]);
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["memory_recall", "memory_search", "memory_read"]);
  const before = (await result(client, "read", { name: "MEMORY.md" })).results;
  for (const scope of ["shared", "private", "both"]) {
    await denied(client, "record", { ...record, scope });
    await denied(client, "update", { scope, content: "changed", expectedRevision: before[0].revision });
    await denied(client, "delete", { scope, name: "2000-01-01-topic.md", expectedRevision: before[0].revision });
  }
  const store = new ExternalMemoryStore(root, { space: "both", readOnly: true });
  await expect(store.record(null, { ...record, scope: "shared" }, "direct")).rejects.toThrow("read-only");
  await expect(store.update(null, { scope: "private", content: "changed" })).rejects.toThrow("read-only");
  await expect(store.delete(null, { scope: "private", name: "2000-01-01-topic.md", expectedRevision: before[0].revision })).rejects.toThrow("read-only");
  expect((await result(client, "read", { name: "MEMORY.md" })).results).toEqual(before);
  expect(await readdir(path.join(root, ".sessions"))).toEqual(["MEMORY.md", "casual"]);
});

test("strict schemas reject invalid calls and memory symlinks cannot cross scope", async () => {
  const root = await fixture();
  const { client } = await connect(root);
  const { tools } = await client.listTools();
  for (const toolName of ["memory_read", "memory_update", "memory_delete"]) {
    const nameProp = tools.find((t) => t.name === toolName).inputSchema.properties.name;
    expect(nameProp.type).toBe("string");
    expect(nameProp.anyOf).toBeUndefined();
    expect(typeof nameProp.pattern).toBe("string");
    expect(typeof nameProp.description).toBe("string");
  }
  for (const [name, args] of [
    ["search", { query: "   " }], ["search", { query: "x", limit: 21 }],
    ["read", { name: "MEMORY.md", offset: -1 }], ["read", { name: "../MEMORY.md" }],
    ["read", { name: "2000-01-01-missing-ext" }], ["read", { name: "slug-only" }],
    ["read", { name: "MEMORY.md", limit: 1.5 }],
    ["record", { ...record, requestId: "" }], ["record", { ...record, requestId: undefined }],
    ["record", { ...record, details: 12 }], ["record", { ...record, share: true }],
    ["record", { ...record, topic: "../escape" }], ["update", { content: "missing revision" }],
    ["update", { name: "INDEX.md", content: "x", expectedRevision: "a".repeat(64) }],
    ["update", { name: "../MEMORY.md", content: "x", expectedRevision: "a".repeat(64) }],
    ["delete", { name: "2000-01-01-test.md" }], ["delete", { name: "MEMORY.md", expectedRevision: "a".repeat(64) }],
    ["delete", { name: "2000-01-01-test.md", expectedRevision: "a".repeat(64), section: "Details" }],
  ]) await denied(client, name, args);
  await mkdir(path.join(root, ".memory-db"));
  await symlink(path.join(root, ".sessions/casual/MEMORY.md"), path.join(root, ".memory-db/shared.sqlite"));
  const response = await call(client, "read", { name: "MEMORY.md" });
  expect(response.isError).toBe(true);
  expect(JSON.stringify(response)).not.toContain("private-marker");
  expect(await readdir(path.join(root, ".sessions"))).toEqual(["MEMORY.md", "casual"]);
});

test("both-space reads resolve single-space sessions and sections without false misses", async () => {
  const root = await fixture();
  const { client } = await connect(root, ["--space=both"]);
  const saved = await result(client, "record", { ...record, scope: "private" });
  const recalled = await result(client, "recall");
  const privateSpace = recalled.spaces.find((s) => s.scope === "private");
  expect(privateSpace.recent[0]).toContain(`| ${saved.name} |`);
  const whole = await result(client, "read", { name: saved.name });
  expect(whole.results).toHaveLength(1);
  expect(whole.results[0].scope).toBe("private");
  expect(whole.results[0].text).toContain("中文 discussion");
  const section = await result(client, "read", { name: saved.name, section: "Details" });
  expect(section.results).toHaveLength(1);
  expect(section.results[0].scope).toBe("private");
  expect(section.results[0].text).toContain("中文 discussion");
  await denied(client, "read", { name: saved.name, section: "Missing" });
});

test("launcher validates arguments, explicit root, and keeps help/errors off stdout", async () => {
  const root = await fixture();
  const run = (args, env = {}) => spawnSync(launcher, args, {
    env: { PATH: process.env.PATH, ...env }, cwd: root, encoding: "utf8", timeout: 10000,
  });
  for (const args of [[], ["--space=invalid"], ["--root"], ["--root="], ["--read-only=false"], ["--agent=casual"], ["positional"], ["--root", "--space=both"]]) {
    const output = run(args);
    expect(output.status).toBe(2);
    expect(output.stdout).toBe("");
    expect(output.stderr).toContain("memory-mcp:");
  }
  const help = run(["--help"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toBe("");
  expect(help.stderr).toContain("Usage:");
  const missing = run(["--root", path.join(root, "missing")]);
  expect(missing.status).toBe(1);
  expect(missing.stdout).toBe("");
  const noBun = run([], { PATH: "/usr/bin:/bin" });
  expect(noBun.status).toBe(1);
  expect(noBun.stderr).toContain("Bun");
  // A fresh checkout must explain the one-time install, never install itself.
  const copy = path.join(root, "memory-mcp.sh");
  await writeFile(copy, await readFile(launcher), { mode: 0o755 });
  const missingDependencies = spawnSync(copy, ["--root", root], {
    env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000,
  });
  expect(missingDependencies.status).toBe(1);
  expect(missingDependencies.stdout).toBe("");
  expect(missingDependencies.stderr).toContain("bun install --cwd");
  expect(missingDependencies.stderr).toContain("--frozen-lockfile");
  expect(await readdir(root)).not.toContain("config");
});
