export const MAX_NORMAL_IMAGE_EDGE = 1600;
export const LONG_IMAGE_ASPECT_THRESHOLD = 2.5;
export const MAX_IMAGE_PIXEL_BUDGET = 1600 * 1600;
export const MIN_LONG_IMAGE_SHORT_EDGE = 720;
export const MAX_CANVAS_EDGE = 8192;

/**
 * Compute resize target dimensions for an image before canvas re-encoding.
 * Normal photos are capped by MAX_NORMAL_IMAGE_EDGE, while ultra-tall/wide
 * screenshots use a pixel-area budget with a readable short-edge floor so
 * narrow text and math formulas are not crushed into illegible strips.
 */
export function computeImageResizeDimensions(
  naturalWidth,
  naturalHeight,
  {
    maxNormalEdge = MAX_NORMAL_IMAGE_EDGE,
    longAspectThreshold = LONG_IMAGE_ASPECT_THRESHOLD,
    maxPixelBudget = MAX_IMAGE_PIXEL_BUDGET,
    minLongShortEdge = MIN_LONG_IMAGE_SHORT_EDGE,
    maxCanvasEdge = MAX_CANVAS_EDGE,
  } = {},
) {
  const w0 = Math.max(1, Math.round(Number(naturalWidth) || 0));
  const h0 = Math.max(1, Math.round(Number(naturalHeight) || 0));
  const longEdge = Math.max(w0, h0);
  const shortEdge = Math.min(w0, h0);
  const aspect = longEdge / shortEdge;
  const isLongImage = aspect > longAspectThreshold;

  let scale = 1;
  if (!isLongImage) {
    if (longEdge > maxNormalEdge) {
      scale = maxNormalEdge / longEdge;
    }
  } else {
    const areaScale = Math.sqrt(maxPixelBudget / (w0 * h0));
    const minReadableScale = Math.min(1, minLongShortEdge / shortEdge);
    scale = Math.min(1, Math.max(areaScale, minReadableScale));
    if (longEdge * scale > maxCanvasEdge) {
      scale = maxCanvasEdge / longEdge;
    }
  }

  return {
    width: Math.max(1, Math.round(w0 * scale)),
    height: Math.max(1, Math.round(h0 * scale)),
    scale,
    isLongImage,
  };
}

export function formatFileBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export const FILE_ATTACHMENT_RE = /\[file:([^\]|\r\n]+?)(?:\|([^\]\r\n]*))?\]/g;

export function formatFileAttachmentTag(file) {
  const ref = String(file?.relativePath || file?.path || file?.name || "").trim();
  if (!ref) return "";
  const sizeLabel =
    typeof file?.sizeLabel === "string" && file.sizeLabel.trim()
      ? file.sizeLabel.trim()
      : (Number.isFinite(file?.size) ? formatFileBytes(file.size) : "");
  return sizeLabel ? `[file:${ref}|${sizeLabel}]` : `[file:${ref}]`;
}

export function formatPromptWithUploadedFiles(text, uploadedFiles = []) {
  const tags = (Array.isArray(uploadedFiles) ? uploadedFiles : [])
    .map((f) => formatFileAttachmentTag(f))
    .filter(Boolean);
  const body = typeof text === "string" ? text : "";
  if (!tags.length) return body;
  if (!body.trim()) return tags.join("\n");
  return `${tags.join("\n")}\n${body}`;
}

function basenameOfPath(filePath) {
  const parts = String(filePath || "").split(/[/\\]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(filePath || "");
}

/**
 * Extract `[file:<path>|<optional size>]` references from a user message,
 * returning structured file descriptors plus the remaining prose text.
 */
export function extractFileAttachmentsFromText(raw) {
  const src = String(raw ?? "");
  if (!src || !src.includes("[file:")) {
    return { files: [], remainingText: src };
  }
  const files = [];
  const re = new RegExp(FILE_ATTACHMENT_RE.source, "g");
  const stripped = src.replace(re, (_full, rawPath, rawMeta) => {
    const cleanPath = String(rawPath || "").trim();
    if (!cleanPath) return "";
    files.push({
      path: cleanPath,
      name: basenameOfPath(cleanPath),
      sizeLabel: typeof rawMeta === "string" ? rawMeta.trim() : "",
    });
    return "";
  });

  if (!files.length) {
    return { files: [], remainingText: src };
  }

  // Collapse leading/trailing blank lines left behind when file tags sat on their own lines.
  const remainingText = stripped.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
  return { files, remainingText };
}

/**
 * On Android browsers, an `<input type="file">` with an empty `accept` triggers a
 * media-centric chooser (Camera / Camcorder / Photos & Videos). Providing
 * non-media MIME/extension tokens without `image/*` or `video/*` routes Android
 * Chromium directly to the system file manager (DocumentsUI / SAF) while keeping
 * all files selectable, whereas desktop/iOS stay unrestricted with empty `accept`.
 */
export function resolveWorkspaceFileInputAccept(userAgent = "") {
  if (/Android/i.test(String(userAgent || ""))) {
    return "application/octet-stream,.md,.tex,.typ";
  }
  return "";
}
