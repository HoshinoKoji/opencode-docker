import { DOMPurify, Marked, hljs, katex } from "./vendor/libs.js";
import { extractFileAttachmentsFromText } from "./upload-helpers.js";

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function unescapeHrefEntities(str) {
  return String(str ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

function parseLineRange(fragment) {
  if (!fragment) return { lineStart: null, lineEnd: null };
  const cleaned = String(fragment).replace(/^#/, "").trim();
  const m = cleaned.match(/^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i);
  if (!m) return { lineStart: null, lineEnd: null };
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!Number.isInteger(start) || start < 1) return { lineStart: null, lineEnd: null };
  const safeEnd = Number.isInteger(end) && end >= start ? end : start;
  return { lineStart: start, lineEnd: safeEnd };
}

/**
 * Parse a Markdown href into a local file reference if it points to a local file
 * (`file:///...`, absolute `/...`, `~/...`, or relative `./foo.js` / `agy-web/server.js#L10-L20`).
 * Returns null for external URLs, anchors, or unsafe schemes.
 */
export function parseLocalFileHref(rawHref) {
  const href = unescapeHrefEntities(rawHref).trim();
  if (!href || href.startsWith("#")) return null;

  if (/^(https?|mailto|tel|javascript|vbscript|data|blob|conversation|sidecar):/i.test(href)) {
    return null;
  }

  let filePath = "";
  let lineStart = null;
  let lineEnd = null;
  let rawFragment = "";

  if (/^file:\/\//i.test(href)) {
    const hashIdx = href.indexOf("#");
    const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    rawFragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";

    let pathPart = withoutHash.replace(/^file:\/\/(?:localhost)?/i, "").split("?")[0];
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // Keep original pathPart if percent-decoding fails.
    }
    filePath = pathPart;
    const range = parseLineRange(rawFragment);
    lineStart = range.lineStart;
    lineEnd = range.lineEnd;
  } else {
    const schemeMatch = href.match(/^([a-z][a-z0-9+.-]*):/i);
    if (schemeMatch && !/^[^:]+:\d+(?:-\d+)?(?:#.*)?$/.test(href)) {
      return null;
    }

    const hashIdx = href.indexOf("#");
    let beforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    rawFragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";

    const colonLine = beforeHash.match(/^(.*?):(\d+)(?:-(\d+))?$/);
    if (colonLine && colonLine[1]) {
      beforeHash = colonLine[1];
      const s = Number(colonLine[2]);
      const e = colonLine[3] ? Number(colonLine[3]) : s;
      if (Number.isInteger(s) && s >= 1) {
        lineStart = s;
        lineEnd = Number.isInteger(e) && e >= s ? e : s;
      }
    } else if (rawFragment) {
      const range = parseLineRange(rawFragment);
      lineStart = range.lineStart;
      lineEnd = range.lineEnd;
    }

    const pathOnly = beforeHash.split("?")[0];
    try {
      filePath = decodeURIComponent(pathOnly);
    } catch {
      filePath = pathOnly;
    }
  }

  if (!filePath || filePath.includes("\0")) return null;
  return {
    path: filePath,
    lineStart,
    lineEnd,
    rawFragment,
  };
}

export function buildRawFileUrlClient(filePath, basePath = "") {
  const qs = new URLSearchParams({ path: filePath });
  if (basePath) qs.set("base", basePath);
  return `/api/files/raw?${qs.toString()}`;
}

export function highlightCodeBlock(code, lang = "") {
  const raw = String(code ?? "");
  const normalizedLang = String(lang || "").trim().toLowerCase();
  if (normalizedLang && hljs.getLanguage(normalizedLang)) {
    try {
      return hljs.highlight(raw, { language: normalizedLang, ignoreIllegals: true }).value;
    } catch {
      // Fall back to escaped text.
    }
  }
  return escapeHtml(raw);
}

/**
 * Highlight a full source file with highlight.js and split into balanced per-line HTML strings
 * so multiline comments/strings remain accurately highlighted across numbered lines.
 */
export function highlightCodeLines(content, lang = "text", { maxHighlightLines = 4000 } = {}) {
  const normalized = String(content ?? "").replace(/\r\n/g, "\n");
  const rawLines = normalized.length === 0 ? [""] : normalized.split("\n");
  const normalizedLang = String(lang || "").trim().toLowerCase();

  if (rawLines.length > maxHighlightLines || !normalizedLang || normalizedLang === "text" || !hljs.getLanguage(normalizedLang)) {
    return rawLines.map((line) => (line ? escapeHtml(line) : " "));
  }

  let highlighted;
  try {
    highlighted = hljs.highlight(normalized, { language: normalizedLang, ignoreIllegals: true }).value;
  } catch {
    return rawLines.map((line) => (line ? escapeHtml(line) : " "));
  }

  // Balance open <span> tags across line breaks.
  const openTags = [];
  const pieces = highlighted.split("\n");
  return pieces.map((piece) => {
    const prefix = openTags.join("");
    const tagRe = /<span\b[^>]*>|<\/span>/g;
    let m;
    while ((m = tagRe.exec(piece)) !== null) {
      if (m[0].startsWith("</")) {
        openTags.pop();
      } else {
        openTags.push(m[0]);
      }
    }
    const suffix = "</span>".repeat(openTags.length);
    const lineHtml = `${prefix}${piece}${suffix}`;
    return lineHtml || " ";
  });
}

function renderKatexSafe(expr, displayMode) {
  try {
    return katex.renderToString(expr.trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch {
    return `<code>${escapeHtml(expr)}</code>`;
  }
}

// Marked extensions for KaTeX block & inline math ($...$, $$...$$, \(...\), \[...\]).
const mathBlockExtension = {
  name: "mathBlock",
  level: "block",
  start(src) {
    const idx1 = src.indexOf("$$");
    const idx2 = src.indexOf("\\[");
    if (idx1 < 0) return idx2;
    if (idx2 < 0) return idx1;
    return Math.min(idx1, idx2);
  },
  tokenizer(src) {
    const dollarMatch = src.match(/^\$\$([\s\S]+?)\$\$(?:\s*(?:\n|$))/);
    if (dollarMatch) {
      return {
        type: "mathBlock",
        raw: dollarMatch[0],
        text: dollarMatch[1].trim(),
      };
    }
    const bracketMatch = src.match(/^\\\[([\s\S]+?)\\\](?:\s*(?:\n|$))/);
    if (bracketMatch) {
      return {
        type: "mathBlock",
        raw: bracketMatch[0],
        text: bracketMatch[1].trim(),
      };
    }
    return undefined;
  },
  renderer(token) {
    return `<div class="md-math-block">${renderKatexSafe(token.text, true)}</div>\n`;
  },
};

const mathInlineExtension = {
  name: "mathInline",
  level: "inline",
  start(src) {
    const idx1 = src.indexOf("$");
    const idx2 = src.indexOf("\\(");
    if (idx1 < 0) return idx2;
    if (idx2 < 0) return idx1;
    return Math.min(idx1, idx2);
  },
  tokenizer(src) {
    // \( ... \) inline LaTeX
    const parenMatch = src.match(/^\\\((.+?)\\\)/s);
    if (parenMatch && parenMatch[1].trim()) {
      return {
        type: "mathInline",
        raw: parenMatch[0],
        text: parenMatch[1].trim(),
      };
    }
    // Inline $$...$$ inside a paragraph
    const dblMatch = src.match(/^\$\$([^$\n]+?)\$\$/);
    if (dblMatch && dblMatch[1].trim()) {
      return {
        type: "mathInline",
        raw: dblMatch[0],
        text: dblMatch[1].trim(),
        display: true,
      };
    }
    // $...$ inline math (avoid matching currency like "$10 and $20" or escaped \$)
    const singleMatch = src.match(/^\$(?!\$|\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/);
    if (singleMatch) {
      const inner = singleMatch[1];
      // Guard against simple currency ranges like "$10 - $20" where inner is just digits/punctuation.
      if (!/^\d[\d,.\s]*$/.test(inner)) {
        return {
          type: "mathInline",
          raw: singleMatch[0],
          text: inner,
        };
      }
    }
    return undefined;
  },
  renderer(token) {
    return `<span class="md-math-inline">${renderKatexSafe(token.text, Boolean(token.display))}</span>`;
  },
};

const MEME_SHORTCODE_START_RE = /^\[meme:([a-z0-9][a-z0-9_-]{0,63})(?:\|([^\]\r\n]*))?\]/;
const MEME_SHORTCODE_SEARCH_RE = /\[meme:[a-z0-9][a-z0-9_-]{0,63}(?:\|[^\]\r\n]*)?\]/;
export const MEME_SHORTCODE_RE = /\[meme:([a-z0-9][a-z0-9_-]{0,63})(?:\|([^\]\r\n]*))?\]/g;

export function renderMemeStickerHtml(id, label = "") {
  const safeId = escapeHtml(id);
  const encodedId = encodeURIComponent(id);
  const cleanLabel = typeof label === "string" ? label.trim() : "";
  const altText = escapeHtml(cleanLabel || id);
  return (
    `<span class="meme-sticker" data-meme-id="${safeId}">` +
    `<img class="meme-sticker-img" src="/api/memes/${encodedId}/image" alt="${altText}" loading="lazy" />` +
    `<span class="meme-sticker-fallback">[meme:${safeId}]</span>` +
    `</span>`
  );
}

export function renderUserTextWithMemes(raw) {
  const src = String(raw ?? "");
  if (!src) return { html: "", hasMemes: false, isStickerOnly: false };
  const re = new RegExp(MEME_SHORTCODE_RE.source, "g");
  let lastIdx = 0;
  let html = "";
  let hasMemes = false;
  let hasNonSpaceText = false;
  let match;
  while ((match = re.exec(src)) !== null) {
    if (match.index > lastIdx) {
      const segment = src.slice(lastIdx, match.index);
      if (segment.trim()) hasNonSpaceText = true;
      html += escapeHtml(segment);
    }
    hasMemes = true;
    html += renderMemeStickerHtml(match[1], match[2] ?? "");
    lastIdx = re.lastIndex;
  }
  if (lastIdx < src.length) {
    const tail = src.slice(lastIdx);
    if (tail.trim()) hasNonSpaceText = true;
    html += escapeHtml(tail);
  }
  return {
    html,
    hasMemes,
    isStickerOnly: hasMemes && !hasNonSpaceText,
  };
}

export function renderUserMessageParts(raw) {
  const { files, remainingText } = extractFileAttachmentsFromText(raw);
  const rendered = renderUserTextWithMemes(remainingText);
  return {
    files,
    text: remainingText,
    ...rendered,
  };
}

const memeStickerExtension = {
  name: "memeSticker",
  level: "inline",
  start(src) {
    const idx = src.search(MEME_SHORTCODE_SEARCH_RE);
    return idx >= 0 ? idx : undefined;
  },
  tokenizer(src) {
    const match = MEME_SHORTCODE_START_RE.exec(src);
    if (!match) return undefined;
    return {
      type: "memeSticker",
      raw: match[0],
      id: match[1],
      label: match[2] ?? "",
    };
  },
  renderer(token) {
    return renderMemeStickerHtml(token.id, token.label);
  },
};

const FILE_LINK_ICON =
  '<svg class="md-file-link-icon" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>' +
  '<path d="M14 3v5h5"/>' +
  "</svg>";

export const LAZY_IMAGE_PLACEHOLDER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function createMarkedInstance(basePath = "", { lazyImages = false } = {}) {
  const marked = new Marked({
    gfm: true,
    breaks: true,
    pedantic: false,
  });

  marked.use({
    extensions: [mathBlockExtension, mathInlineExtension, memeStickerExtension],
    renderer: {
      paragraph(token) {
        const body = this.parser.parseInline(token.tokens);
        const tokens = Array.isArray(token.tokens) ? token.tokens : [];
        const hasMeme = tokens.some((t) => t.type === "memeSticker");
        const onlyMemesAndSpace =
          hasMeme &&
          tokens.every(
            (t) =>
              t.type === "memeSticker" ||
              t.type === "br" ||
              (t.type === "text" && !String(t.text || "").trim()),
          );
        if (onlyMemesAndSpace) {
          return `<p class="meme-sticker-row">${body}</p>\n`;
        }
        return `<p>${body}</p>\n`;
      },

      code({ text, lang }) {
        const displayLang = String(lang || "").trim().split(/\s+/)[0] || "text";
        const highlighted = highlightCodeBlock(text, displayLang);
        return (
          `<div class="code-block"><div class="code-header"><span>${escapeHtml(displayLang)}</span>` +
          `<button class="copy-code-btn" type="button">复制</button></div>` +
          `<pre><code class="hljs language-${escapeHtml(displayLang)}">${highlighted}</code></pre></div>\n`
        );
      },

      html({ text }) {
        // Escape raw HTML in Markdown to prevent arbitrary markup injection.
        return escapeHtml(text);
      },

      table(token) {
        const headerCells = token.header
          .map((cell, idx) => {
            const align = token.align[idx];
            const style = align ? ` style="text-align:${align}"` : "";
            return `<th${style}>${this.parser.parseInline(cell.tokens)}</th>`;
          })
          .join("");
        const bodyRows = token.rows
          .map((row) => {
            const tds = row
              .map((cell, idx) => {
                const align = token.align[idx];
                const style = align ? ` style="text-align:${align}"` : "";
                return `<td${style}>${this.parser.parseInline(cell.tokens)}</td>`;
              })
              .join("");
            return `<tr>${tds}</tr>`;
          })
          .join("");
        return `<div class="md-table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>\n`;
      },

      listitem(item) {
        let body = this.parser.parse(item.tokens);
        // Strip single wrapping <p> inside compact list items for tighter spacing.
        if (!item.loose) {
          body = body.replace(/^<p>([\s\S]*?)<\/p>\n?$/, "$1");
        }
        if (item.task) {
          const checked = Boolean(item.checked);
          return (
            `<li class="task-item${checked ? " done" : ""}">` +
            `<span class="task-box${checked ? " checked" : ""}" aria-hidden="true">${checked ? "✓" : ""}</span>` +
            `<span class="task-text">${body}</span></li>\n`
          );
        }
        return `<li>${body}</li>\n`;
      },

      list(token) {
        const tag = token.ordered ? "ol" : "ul";
        const startAttr = token.ordered && token.start !== 1 && token.start !== "" ? ` start="${token.start}"` : "";
        const hasTask = !token.ordered && token.items.some((it) => it.task);
        const cls = hasTask ? ' class="task-list"' : "";
        const body = token.items.map((it) => this.listitem(it)).join("");
        return `<${tag}${startAttr}${cls}>\n${body}</${tag}>\n`;
      },

      link(token) {
        const rawHref = String(token.href || "").trim();
        const labelHtml = this.parser.parseInline(token.tokens);
        const plainText = String(token.text || "");

        if (/^(https?:\/\/|mailto:)/i.test(rawHref)) {
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
          return `<a href="${escapeHtml(rawHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${labelHtml}</a>`;
        }

        const local = parseLocalFileHref(rawHref);
        if (!local) {
          return labelHtml;
        }

        const lineTag = local.lineStart
          ? local.lineEnd && local.lineEnd !== local.lineStart
            ? `L${local.lineStart}–${local.lineEnd}`
            : `L${local.lineStart}`
          : "";
        const labelAlreadyHasLine =
          lineTag && (plainText.includes(`:${local.lineStart}`) || plainText.includes(`L${local.lineStart}`));
        const lineBadge =
          lineTag && !labelAlreadyHasLine
            ? `<span class="md-file-link-lines">${escapeHtml(lineTag)}</span>`
            : "";

        const attrs = [
          `class="md-file-link"`,
          `href="#file=${escapeHtml(encodeURIComponent(local.path))}"`,
          `data-file-path="${escapeHtml(local.path)}"`,
          `title="查看文件：${escapeHtml(local.path)}${lineTag ? ` (${escapeHtml(lineTag)})` : ""}"`,
        ];
        if (local.lineStart) attrs.push(`data-line-start="${local.lineStart}"`);
        if (local.lineEnd) attrs.push(`data-line-end="${local.lineEnd}"`);
        if (basePath) attrs.push(`data-file-base="${escapeHtml(basePath)}"`);

        return `<a ${attrs.join(" ")}>${FILE_LINK_ICON}<span class="md-file-link-label">${labelHtml}</span>${lineBadge}</a>`;
      },

      image(token) {
        const rawHref = String(token.href || "").trim();
        const alt = escapeHtml(token.text || "");
        if (/^https?:\/\//i.test(rawHref)) {
          if (lazyImages) {
            return (
              `<img class="md-inline-img lazy-img" src="${LAZY_IMAGE_PLACEHOLDER}"` +
              ` data-lazy-src="${escapeHtml(rawHref)}" alt="${alt}" decoding="async">`
            );
          }
          return `<img class="md-inline-img" src="${escapeHtml(rawHref)}" alt="${alt}" loading="lazy">`;
        }
        const local = parseLocalFileHref(rawHref);
        if (!local) return alt;
        const rawUrl = buildRawFileUrlClient(local.path, basePath);
        const baseAttr = basePath ? ` data-file-base="${escapeHtml(basePath)}"` : "";
        if (lazyImages) {
          return (
            `<img class="md-inline-img clickable lazy-img" src="${LAZY_IMAGE_PLACEHOLDER}"` +
            ` data-lazy-src="${escapeHtml(rawUrl)}" alt="${alt}" decoding="async"` +
            ` data-file-path="${escapeHtml(local.path)}"${baseAttr} title="点击查看图片：${escapeHtml(local.path)}">`
          );
        }
        return (
          `<img class="md-inline-img clickable" src="${escapeHtml(rawUrl)}" alt="${alt}" loading="lazy"` +
          ` data-file-path="${escapeHtml(local.path)}"${baseAttr} title="点击查看图片：${escapeHtml(local.path)}">`
        );
      },
    },
  });

  return marked;
}

const defaultMarked = createMarkedInstance("");
const defaultLazyMarked = createMarkedInstance("", { lazyImages: true });

const SANITIZE_CONFIG = {
  USE_PROFILES: { html: true, svg: true, mathMl: true },
  ADD_ATTR: [
    "target",
    "rel",
    "loading",
    "decoding",
    "data-copy",
    "data-meme-id",
    "data-lazy-src",
    "data-file-path",
    "data-file-base",
    "data-line-start",
    "data-line-end",
  ],
};

export function renderMarkdown(raw, options = {}) {
  const src = String(raw || "");
  if (!src.trim()) return "";
  const basePath = typeof options?.basePath === "string" ? options.basePath : "";
  const lazyImages = Boolean(options?.lazyImages);
  const instance = basePath
    ? createMarkedInstance(basePath, { lazyImages })
    : lazyImages
      ? defaultLazyMarked
      : defaultMarked;
  const rendered = instance.parse(src);
  if (DOMPurify && typeof DOMPurify.sanitize === "function") {
    return DOMPurify.sanitize(rendered, SANITIZE_CONFIG);
  }
  return rendered;
}
