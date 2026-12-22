import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { stat } from "node:fs/promises";
import * as z from "zod/v4";
import { ExternalMemoryStore } from "./policy.js";
import { help, parseOptions } from "./options.js";
import { RECORD_FILENAME } from "../memory-plugin/format.js";

const text = z.string().min(1).max(100000).refine((value) => !!value.trim(), "Must be non-empty.");
const scope = z.enum(["shared", "private", "both"]).optional();
const sessionName = z.string().regex(RECORD_FILENAME)
  .describe("Exact session or topic filename ending in .md (e.g. '2026-01-01-topic.md' or 'topic-slug.md').");
const readableName = z.string().regex(new RegExp(`^(?:MEMORY|INDEX)\\.md$|${RECORD_FILENAME.source}`))
  .describe("Exact filename ending in .md: 'MEMORY.md', 'INDEX.md', 'YYYY-MM-DD-<topic>.md', or 'topic-<slug>.md'.");
const updatableName = z.string().regex(new RegExp(`^MEMORY\\.md$|${RECORD_FILENAME.source}`))
  .describe("Exact filename ending in .md: 'MEMORY.md' (default), 'YYYY-MM-DD-<topic>.md', or 'topic-<slug>.md'.");
const expectedRevision = z.string().regex(/^[a-f0-9]{64}$/).describe("Full document revision returned by memory_read.");
const schemas = {
  recall: z.strictObject({ scope }),
  search: z.strictObject({ scope, query: z.string().min(1).max(500), limit: z.int().min(1).max(20).optional() }),
  read: z.strictObject({ scope, name: readableName, section: z.string().min(1).describe("Exact heading title without # markers; unsupported for INDEX.md.").optional(), offset: z.int().min(0).optional(), limit: z.int().min(1).max(20000).optional() }),
  record: z.strictObject({
    scope, requestId: z.string().min(1).max(200).refine((value) => !!value.trim()),
    topic: z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    goal: text, conclusion: text, details: text,
    decisions: z.string().max(100000).optional(), nextSteps: z.string().max(100000).optional(), preferences: z.string().max(100000).optional(),
  }),
  topic_upsert: z.strictObject({ scope, slug: text, title: text, summary: text, content: text, expectedRevision: expectedRevision.optional(),
    aliases: z.array(z.string()).optional(), tags: z.array(z.string()).optional() }),
  update: z.strictObject({ scope, name: updatableName.optional(), section: z.string().min(1).optional(), content: text.optional(),
    edits: z.array(z.strictObject({ section: text, content: text })).min(1).optional(), expectedRevision }),
  delete: z.strictObject({ scope, name: sessionName, expectedRevision }),
};
const descriptions = {
  topic_upsert: "Create a durable topic card or replace it after a complete read with expectedRevision.",
  recall: "Review summary/navigation, section titles and five recent records. Unsummarized bodies up to 2000 characters return in full (mode=full); longer files report missing summaries (mode=overview). Use memory_read with section for details.",
  search: "Search literal whitespace-separated terms; returns match count and up to 20 matches.",
  read: "Read a returned filename or MEMORY.md, optionally by exact section title; missing/ambiguous titles fail. Includes heading and nested sections. Pagination is section-relative; metadata/revision cover the full file. Read all selected pages before section update, or all whole-body pages before full update. INDEX.md supports only whole-body pagination.",
  record: "Save a topic and rebuild its index. Returns name and logicalPath, logical SQLite document identifiers; the Markdown body is stored in the database. Supply a unique requestId; reuse the same ID and content on retries, including after a lost response.",
  update: "Update the Markdown body of MEMORY.md (default) or an existing session record. Read all selected-section or full-body pages first. Section content must include the original heading title/level and may contain lower-level nested headings. Other sections and metadata, including the stored summary, are preserved (except updated_at). Stale full-file revisions fail.",
  delete: "Delete one existing session record only at the user's explicit request. Read its exact name and full revision first. Requires SQLite v2; deletion removes the record from normal reads, search, recall, index and export while retaining history.",
};

export function createServer(options) {
  const store = new ExternalMemoryStore(options.root, options);
  const server = new McpServer({ name: "workspace-memory", version: "1.0.0" }, {
    instructions: `Memory policy: ${options.space ?? "shared"}; ${options.readOnly ? "read-only" : "writes enabled"}. External clients are not authenticated as harness agents. Respect harness memory permissions, plan/temp modes, and user recording consent. With both spaces enabled, specify one scope for every write.`,
  });
  for (const [operation, inputSchema] of Object.entries(schemas)) {
    const writing = ["record", "topic_upsert", "update", "delete"].includes(operation);
    if (writing && options.readOnly) continue;
    server.registerTool(`memory_${operation}`, {
      description: descriptions[operation], inputSchema,
      annotations: { readOnlyHint: !writing, destructiveHint: operation === "update" || operation === "delete", openWorldHint: false },
    }, async (args) => {
      try {
        // Enforced independently of discovery and schema validation.
        store.scopes(null, args.scope, writing);
        const { requestId, ...input } = args;
        const result = operation === "record"
          ? { ...await store.record(null, input, `mcp:${requestId}`), requestId }
          : await store[operation](null, input);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    });
  }
  return server;
}

if (import.meta.main) {
  let options;
  try { options = parseOptions(process.argv.slice(2)); }
  catch (error) { console.error(`memory-mcp: ${error.message}`); process.exit(2); }
  if (options.help) { console.error(help); process.exit(0); }
  try {
    if (!(await stat(options.root)).isDirectory()) throw new Error("Memory root must be an existing directory.");
    const handle = serveStdio(() => createServer(options));
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void handle.close(); });
  } catch (error) { console.error(`memory-mcp: ${error.message}`); process.exitCode = 1; }
}
