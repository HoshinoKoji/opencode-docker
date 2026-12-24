export const DEFAULT_AGY_BOOT_LIMIT = 18000;
const MAX_RECENT_LINE = 260;
const MAX_SHORT_TERM_CHARS = 2400;
const SPACE_SEPARATOR = "\n\n---\n\n";
const MIN_TEXT_CHUNK = 16;

function clipLine(line, max = MAX_RECENT_LINE) {
  const clean = String(line ?? "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function buildSpaceParts({ scope, memory, recent, topics = [], shortTerm = null }) {
  const body = memory?.text?.trim() ?? "";
  const shortTermText = shortTerm?.text?.trim() ?? "";
  const shortTermName = shortTermText ? shortTerm?.name : null;
  const recentLines = (recent ?? []).map((line) => clipLine(line)).filter(Boolean);
  const sectionTitles = (memory?.sections ?? []).map(({ title }) => title).filter(Boolean);
  const topicLines = (topics ?? [])
    .filter((t) => !shortTermName || t.name !== shortTermName)
    .map((t) => clipLine(`- ${t.name}: ${t.title} — ${t.summary}`))
    .filter(Boolean);
  if (!body && !shortTermText && !recentLines.length && !sectionTitles.length && !topicLines.length) return null;
  const bodyBlock = body
    ? body
    : sectionTitles.length
      ? `No summary section found. Available MEMORY.md sections: ${sectionTitles.join(", ")}`
      : "";
  const clippedShortTerm = shortTermText.length > MAX_SHORT_TERM_CHARS
    ? `${shortTermText.slice(0, MAX_SHORT_TERM_CHARS - 1).trimEnd()}…`
    : shortTermText;
  const shortTermBlock = clippedShortTerm
    ? `### Short-term buffer (${scope})\n${clippedShortTerm}`
    : "";
  const topicsBlock = topicLines.length
    ? `### Topic cards (${scope})\n${topicLines.join("\n")}`
    : "";
  const recentHeader = `### Recent records (${scope})`;
  return {
    scope,
    heading: `## Space: ${scope} (mode: ${memory?.mode ?? "overview"})`,
    bodyBlock,
    shortTermBlock,
    topicsBlock,
    recentHeader,
    recentLines: recentLines.map((line) => `- ${line}`),
  };
}

function renderSpace(parts, { body = parts.bodyBlock, shortTerm = parts.shortTermBlock, topics = parts.topicsBlock, recentLines = parts.recentLines } = {}) {
  const blocks = [parts.heading];
  if (body) blocks.push(body);
  if (shortTerm) blocks.push(shortTerm);
  if (topics) blocks.push(topics);
  if (recentLines.length) blocks.push(`${parts.recentHeader}\n${recentLines.join("\n")}`);
  return blocks.join("\n\n");
}

function allocateFairly(needs, budget) {
  const alloc = needs.map(() => 0);
  if (budget <= 0) return alloc;
  let remaining = budget;
  let active = needs.map((n, i) => (n > 0 ? i : -1)).filter((i) => i >= 0);
  while (active.length && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (const i of active) {
        if (remaining <= 0) break;
        if (alloc[i] < needs[i]) {
          alloc[i] += 1;
          remaining -= 1;
        }
      }
      break;
    }
    const next = [];
    for (const i of active) {
      const want = needs[i] - alloc[i];
      const give = Math.min(want, share);
      alloc[i] += give;
      remaining -= give;
      if (alloc[i] < needs[i]) next.push(i);
    }
    active = next;
  }
  return alloc;
}

function fitBody(bodyBlock, maxBytesWithJoiner) {
  if (!bodyBlock || maxBytesWithJoiner < 2 + MIN_TEXT_CHUNK) return "";
  const maxChars = maxBytesWithJoiner - 2;
  if (bodyBlock.length <= maxChars) return bodyBlock;
  return `${bodyBlock.slice(0, maxChars - 1).trimEnd()}…`;
}

function fitRecentLines(recentHeader, recentLines, maxBytesWithJoiner) {
  if (!recentLines.length) return [];
  const headerCost = 2 + recentHeader.length;
  if (maxBytesWithJoiner < headerCost + 1 + MIN_TEXT_CHUNK) return [];
  let remaining = maxBytesWithJoiner - headerCost;
  const kept = [];
  for (const line of recentLines) {
    const cost = 1 + line.length;
    if (cost <= remaining) {
      kept.push(line);
      remaining -= cost;
    } else if (!kept.length && remaining >= 1 + MIN_TEXT_CHUNK) {
      kept.push(`${line.slice(0, remaining - 2).trimEnd()}…`);
      break;
    } else {
      break;
    }
  }
  return kept;
}

export function formatBootMessage(recalled, { limit = DEFAULT_AGY_BOOT_LIMIT } = {}) {
  const entries = (recalled?.spaces ?? []).map(buildSpaceParts).filter(Boolean);
  if (!entries.length) return "";
  const activeSpaces = entries.map(({ scope }) => scope).join(",");
  const openTag = `<workspace_memory_boot spaces="${activeSpaces}">`;
  const closeTag = "</workspace_memory_boot>";
  const header = [
    openTag,
    "Automatic read-only startup recall from workspace-memory. Integrate relevant context naturally; use memory_read (with exact section title) or memory_search for further details without repeating memory_recall unless needed.",
  ].join("\n");
  const full = `${header}\n\n${entries.map((entry) => renderSpace(entry)).join(SPACE_SEPARATOR)}\n${closeTag}`;
  if (full.length <= limit) return full;

  const suffix = `\n\n[truncated at ${limit} chars; call memory_read with section for full details]\n${closeTag}`;
  const hardSlice = () => (limit < suffix.length
    ? full.slice(0, limit)
    : `${full.slice(0, limit - suffix.length).trimEnd()}${suffix}`);

  // Priority-aware structural budget: keep every space's heading + Topic cards first,
  // then allocate remaining budget fairly to MEMORY.md summaries, then recent records.
  const fixedOverhead = header.length + 2 + SPACE_SEPARATOR.length * (entries.length - 1) + suffix.length;
  const pinnedCost = entries.reduce(
    (sum, entry) => sum + entry.heading.length + (entry.topicsBlock ? 2 + entry.topicsBlock.length : 0),
    0,
  );
  let remaining = limit - fixedOverhead - pinnedCost;
  if (remaining < 0) return hardSlice();

  const bodyNeeds = entries.map((entry) => (entry.bodyBlock ? 2 + entry.bodyBlock.length : 0));
  const shortTermNeeds = entries.map((entry) => (entry.shortTermBlock ? 2 + entry.shortTermBlock.length : 0));
  const combinedNeeds = entries.map((_, i) => bodyNeeds[i] + shortTermNeeds[i]);
  const spaceAllocs = allocateFairly(combinedNeeds, remaining);
  const shortTerms = [];
  const bodies = [];
  for (let i = 0; i < entries.length; i += 1) {
    // Within each space's budget, reserve up to half (or actual need) for short-term buffer,
    // leaving the rest for MEMORY.md summary.
    const stCap = bodyNeeds[i] > 0 ? Math.min(shortTermNeeds[i], Math.floor(spaceAllocs[i] / 2)) : shortTermNeeds[i];
    const stText = fitBody(entries[i].shortTermBlock, stCap);
    const stUsed = stText ? 2 + stText.length : 0;
    const bodyText = fitBody(entries[i].bodyBlock, spaceAllocs[i] - stUsed);
    const bodyUsed = bodyText ? 2 + bodyText.length : 0;
    shortTerms.push(stText);
    bodies.push(bodyText);
    remaining -= stUsed + bodyUsed;
  }

  const recentNeeds = entries.map((entry) => (entry.recentLines.length
    ? 2 + entry.recentHeader.length + 1 + entry.recentLines.join("\n").length
    : 0));
  const recentAllocs = allocateFairly(recentNeeds, remaining);
  const recents = entries.map((entry, i) => fitRecentLines(entry.recentHeader, entry.recentLines, recentAllocs[i]));

  const rendered = entries
    .map((entry, i) => renderSpace(entry, { body: bodies[i], shortTerm: shortTerms[i], recentLines: recents[i] }))
    .join(SPACE_SEPARATOR);
  const structured = `${header}\n\n${rendered}${suffix}`;
  return structured.length <= limit ? structured : hardSlice();
}

export function formatAgySessionStart(recalled, options) {
  const message = formatBootMessage(recalled, options);
  if (!message) return { injectSteps: [] };
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}
