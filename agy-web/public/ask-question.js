export function isAskQuestionItem(item) {
  if (!item || item.type !== "tool") return false;
  if (item.askQuestion && Array.isArray(item.askQuestion.questions) && item.askQuestion.questions.length > 0) {
    return true;
  }
  const name = String(item.name || "").trim().toLowerCase();
  if (name === "ask_question") return true;
  if (!name && typeof item.title === "string") {
    return /^(?:run\s+)?ask_question\b/i.test(item.title.trim());
  }
  return false;
}

export function extractAskQuestionPayloadFromItem(item) {
  if (!item || item.type !== "tool") return null;
  if (item.askQuestion && Array.isArray(item.askQuestion.questions) && item.askQuestion.questions.length > 0) {
    return item.askQuestion;
  }
  if (!isAskQuestionItem(item)) return null;

  let args = item.args ?? item.rawInput;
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
    const options = rawOptions.map((opt) => String(opt ?? "").trim()).filter(Boolean);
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

const RECOMMENDED_PREFIX_RE = /^(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|（\s*推荐\s*）|\(\s*推荐\s*\))\s*[:：\-–—]?\s*/i;
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|（\s*推荐\s*）|\(\s*推荐\s*\))$/i;

export function parseOptionLabel(rawOption) {
  const raw = String(rawOption ?? "").trim();
  if (RECOMMENDED_PREFIX_RE.test(raw)) {
    const cleaned = raw.replace(RECOMMENDED_PREFIX_RE, "").trim();
    return { label: cleaned || raw, recommended: true, raw };
  }
  if (RECOMMENDED_SUFFIX_RE.test(raw)) {
    const cleaned = raw.replace(RECOMMENDED_SUFFIX_RE, "").trim();
    return { label: cleaned || raw, recommended: true, raw };
  }
  return { label: raw, recommended: false, raw };
}

export function getAskQuestionState(messages, itemId, { running = false, sending = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const idx = list.findIndex((m) => m && m.id === itemId);
  if (idx < 0) {
    return { active: false, answered: false, waitingTurnEnd: false };
  }

  for (let i = idx + 1; i < list.length; i++) {
    const next = list[i];
    if (!next) continue;
    if (next.type === "user" || next.type === "divider") {
      return { active: false, answered: true, waitingTurnEnd: false };
    }
    if (next.type === "tool" && extractAskQuestionPayloadFromItem(next)) {
      return { active: false, answered: true, waitingTurnEnd: false };
    }
  }

  if (running || sending) {
    return { active: false, answered: false, waitingTurnEnd: true };
  }
  return { active: true, answered: false, waitingTurnEnd: false };
}

function normalizeMatchText(str) {
  return String(str || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function isSyntheticAskQuestionEcho(messages, itemIndex) {
  const list = Array.isArray(messages) ? messages : [];
  const item = list[itemIndex];
  if (!item || item.type !== "assistant") return false;
  if (Array.isArray(item.images) && item.images.length > 0) return false;
  const text = String(item.text || "").trim();
  if (!text) return false;

  let askPayload = null;
  for (let i = itemIndex - 1; i >= 0; i--) {
    const prev = list[i];
    if (!prev) continue;
    if (prev.type === "user" || prev.type === "divider") break;
    const payload = extractAskQuestionPayloadFromItem(prev);
    if (payload) {
      askPayload = payload;
      break;
    }
  }
  if (!askPayload) return false;

  const questionNorms = askPayload.questions.map((q) => normalizeMatchText(q.question)).filter(Boolean);
  const optionNorms = new Set();
  for (const q of askPayload.questions) {
    for (const opt of q.options) {
      optionNorms.add(normalizeMatchText(opt));
      optionNorms.add(normalizeMatchText(parseOptionLabel(opt).label));
    }
  }
  optionNorms.add("other");
  optionNorms.add("其他");

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return false;

  let matchedQuestionCount = 0;
  for (const line of lines) {
    const optMatch = line.match(/^(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+(.+)$/);
    if (optMatch) {
      const candidate = normalizeMatchText(optMatch[1]);
      if (optionNorms.has(candidate)) continue;
      // Allow partial streaming option line if it's a prefix of a known option.
      if (item.streaming && [...optionNorms].some((o) => o.startsWith(candidate))) continue;
      return false;
    }

    const lineNorm = normalizeMatchText(line.replace(/^\d+[.)]\s+/, ""));
    const isQuestionLine = questionNorms.some((q) => {
      if (lineNorm === q) return true;
      if (lineNorm.startsWith(q)) {
        const rest = lineNorm.slice(q.length).trim();
        if (/^(?:\(select all that apply\)|\(multi[- ]?select\)|（可多选）|\(可多选\))$/i.test(rest)) {
          return true;
        }
      }
      if (item.streaming && q.startsWith(lineNorm)) return true;
      return false;
    });

    if (isQuestionLine) {
      matchedQuestionCount += 1;
      continue;
    }
    return false;
  }

  return matchedQuestionCount > 0 || Boolean(item.streaming);
}

export function createAskQuestionDraft(questions) {
  return (Array.isArray(questions) ? questions : []).map(() => ({
    selected: [],
    otherSelected: false,
    otherText: "",
  }));
}

export function getQuestionAnswerParts(question, entry) {
  if (!question || !entry) return [];
  const parts = [];
  const selected = Array.isArray(entry.selected) ? entry.selected : [];
  for (const idx of selected) {
    if (Number.isInteger(idx) && idx >= 0 && idx < question.options.length) {
      parts.push(parseOptionLabel(question.options[idx]).label);
    }
  }
  if (entry.otherSelected) {
    const custom = String(entry.otherText || "").trim();
    if (custom) parts.push(custom);
  }
  return parts;
}

export function validateAskQuestionDraft(questions, draft) {
  const list = Array.isArray(questions) ? questions : [];
  const entries = Array.isArray(draft) ? draft : [];
  const missingIndices = [];
  let answeredCount = 0;

  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const entry = entries[i] || { selected: [], otherSelected: false, otherText: "" };
    const parts = getQuestionAnswerParts(q, entry);
    const emptyOther = Boolean(entry.otherSelected && !String(entry.otherText || "").trim());
    if (parts.length > 0 && !emptyOther) {
      answeredCount += 1;
    } else {
      missingIndices.push(i);
    }
  }

  return {
    complete: list.length > 0 && missingIndices.length === 0,
    answeredCount,
    totalCount: list.length,
    missingIndices,
  };
}

export function formatAskQuestionAnswer(questions, draft) {
  const list = Array.isArray(questions) ? questions : [];
  const entries = Array.isArray(draft) ? draft : [];
  if (!list.length) return "";

  if (list.length === 1) {
    const parts = getQuestionAnswerParts(list[0], entries[0]);
    if (!parts.length) return "";
    if (parts.length === 1) return parts[0];
    return parts.map((p) => `- ${p}`).join("\n");
  }

  const blocks = [];
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const parts = getQuestionAnswerParts(q, entries[i]);
    if (!parts.length) continue;
    const answerText = parts.length === 1 ? parts[0] : parts.join("；");
    blocks.push(`${i + 1}. ${q.question}\n回答：${answerText}`);
  }
  return blocks.join("\n\n");
}
