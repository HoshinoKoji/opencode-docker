import {
  createAskQuestionDraft,
  extractAskQuestionPayloadFromItem,
  formatAskQuestionAnswer,
  getAskQuestionState,
  isSyntheticAskQuestionEcho,
  parseOptionLabel,
  validateAskQuestionDraft,
} from "./ask-question.js";
import { buildGifStoryboardInBrowser, detectImageMimeFromBytes } from "./gif-storyboard.js";
import {
  LAZY_IMAGE_PLACEHOLDER,
  escapeHtml,
  highlightCodeLines,
  renderMarkdown,
  renderUserMessageParts,
} from "./markdown.js";
import { createMemePicker } from "./memes-ui.js";
import {
  computeImageResizeDimensions,
  formatFileBytes,
  formatPromptWithUploadedFiles,
  resolveWorkspaceFileInputAccept,
} from "./upload-helpers.js";

const MESSAGE_PAGE_SIZE = 30;
const MAX_CONCURRENT_IMAGES = 4;

const state = {
  sessions: [],
  currentSessionId: null,
  snapshot: null,
  msgWindow: {
    sessionId: null,
    totalMessages: 0,
    startIndex: 0,
    hasMore: false,
    loadingOlder: false,
    bufferedOlder: [],
  },
  quota: null,
  quotaLoading: false,
  quotaError: "",
  planOpen: false,
  planDismissedSig: "",
  activity: null,
  activityOpen: false,
  activityDismissedSig: "",
  activityDetail: {
    open: false,
    kind: null,
    id: "",
    loading: false,
    data: null,
    error: "",
    timer: null,
    requestSeq: 0,
  },
  ws: null,
  wsConnected: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  pingTimer: null,
  attachments: [],
  fileAttachments: [],
  askQuestionDrafts: new Map(),
  sending: false,
  autoScroll: true,
  defaultCwd: "",
  fileBrowser: {
    open: false,
    mobileView: "dir",
    dirPath: "",
    dirData: null,
    dirLoading: false,
    dirError: "",
    showHidden: false,
    filter: "",
    filePath: "",
    fileData: null,
    fileLoading: false,
    fileError: "",
    viewMode: "preview",
    wrapLines: localStorage.getItem("agy_web_file_wrap") === "1" || window.innerWidth <= 840,
    lineStart: null,
    lineEnd: null,
    roots: [],
    requestSeq: 0,
  },
};

const el = {
  sidebar: document.getElementById("sidebar"),
  drawerBackdrop: document.getElementById("drawer-backdrop"),
  openDrawerBtn: document.getElementById("open-drawer-btn"),
  closeDrawerBtn: document.getElementById("close-drawer-btn"),
  themeToggle: document.getElementById("theme-toggle"),
  themeColorMeta: document.getElementById("theme-color-meta"),
  wsDot: document.getElementById("ws-dot"),
  newChatBtn: document.getElementById("new-chat-btn"),
  filesBtn: document.getElementById("files-btn"),
  forkBtn: document.getElementById("fork-btn"),
  reloadBtn: document.getElementById("reload-btn"),
  sessionList: document.getElementById("session-list"),
  sidebarQuotaBtn: document.getElementById("sidebar-quota-btn"),
  sidebarQuotaSummary: document.getElementById("sidebar-quota-summary"),
  sidebarQuotaFill: document.getElementById("sidebar-quota-fill"),
  workspacePath: document.getElementById("workspace-path"),
  workspacePathText: document.getElementById("workspace-path-text"),
  agentVersion: document.getElementById("agent-version"),
  sessionTitle: document.getElementById("session-title"),
  configPill: document.getElementById("config-pill"),
  configPillText: document.getElementById("config-pill-text"),
  usageBadge: document.getElementById("usage-badge"),
  quotaBtn: document.getElementById("quota-btn"),
  quotaPillText: document.getElementById("quota-pill-text"),
  planDock: document.getElementById("plan-dock"),
  activityDock: document.getElementById("activity-dock"),
  viewport: document.getElementById("messages-viewport"),
  messages: document.getElementById("messages"),
  scrollBottomBtn: document.getElementById("scroll-bottom-btn"),
  permissionsDock: document.getElementById("permissions-dock"),
  slashMenu: document.getElementById("slash-menu"),
  memePickerBackdrop: document.getElementById("meme-picker-backdrop"),
  memePicker: document.getElementById("meme-picker"),
  attachmentStrip: document.getElementById("attachment-strip"),
  composerForm: document.getElementById("composer-form"),
  imageInput: document.getElementById("image-input"),
  fileInput: document.getElementById("file-input"),
  attachBtn: document.getElementById("attach-btn"),
  attachMenu: document.getElementById("attach-menu"),
  attachImageOpt: document.getElementById("attach-image-opt"),
  attachFileOpt: document.getElementById("attach-file-opt"),
  memePickerBtn: document.getElementById("meme-picker-btn"),
  promptInput: document.getElementById("prompt-input"),
  sendBtn: document.getElementById("send-btn"),
  stopBtn: document.getElementById("stop-btn"),
  configSheet: document.getElementById("config-sheet"),
  configSheetBackdrop: document.getElementById("config-sheet-backdrop"),
  configSheetBody: document.getElementById("config-sheet-body"),
  closeSheetBtn: document.getElementById("close-sheet-btn"),
  quotaSheet: document.getElementById("quota-sheet"),
  quotaSheetBackdrop: document.getElementById("quota-sheet-backdrop"),
  quotaSheetBody: document.getElementById("quota-sheet-body"),
  closeQuotaBtn: document.getElementById("close-quota-btn"),
  refreshQuotaBtn: document.getElementById("refresh-quota-btn"),
  activitySheet: document.getElementById("activity-sheet"),
  activitySheetBackdrop: document.getElementById("activity-sheet-backdrop"),
  activitySheetTitle: document.getElementById("activity-sheet-title"),
  activitySheetSubtitle: document.getElementById("activity-sheet-subtitle"),
  activitySheetBody: document.getElementById("activity-sheet-body"),
  closeActivityBtn: document.getElementById("close-activity-btn"),
  refreshActivityBtn: document.getElementById("refresh-activity-btn"),
  fileModalBackdrop: document.getElementById("file-modal-backdrop"),
  fileModal: document.getElementById("file-modal"),
  fileBackBtn: document.getElementById("file-back-btn"),
  fileBreadcrumbs: document.getElementById("file-breadcrumbs"),
  fileRootTabs: document.getElementById("file-root-tabs"),
  fileRefreshBtn: document.getElementById("file-refresh-btn"),
  closeFileModalBtn: document.getElementById("close-file-modal-btn"),
  fileBrowserPane: document.getElementById("file-browser-pane"),
  fileFilterInput: document.getElementById("file-filter-input"),
  fileHiddenToggle: document.getElementById("file-hidden-toggle"),
  fileDirList: document.getElementById("file-dir-list"),
  fileViewerPane: document.getElementById("file-viewer-pane"),
  fileViewerToolbar: document.getElementById("file-viewer-toolbar"),
  fileViewerName: document.getElementById("file-viewer-name"),
  fileViewerInfo: document.getElementById("file-viewer-info"),
  fileLineJumpBtn: document.getElementById("file-line-jump-btn"),
  fileModeSwitch: document.getElementById("file-mode-switch"),
  fileModePreviewBtn: document.getElementById("file-mode-preview-btn"),
  fileModeSourceBtn: document.getElementById("file-mode-source-btn"),
  fileWrapBtn: document.getElementById("file-wrap-btn"),
  fileCopyPathBtn: document.getElementById("file-copy-path-btn"),
  fileDownloadBtn: document.getElementById("file-download-btn"),
  fileViewerContent: document.getElementById("file-viewer-content"),
  lightboxBackdrop: document.getElementById("lightbox-backdrop"),
  lightboxModal: document.getElementById("lightbox-modal"),
  lightboxCaption: document.getElementById("lightbox-caption"),
  lightboxZoomOut: document.getElementById("lightbox-zoom-out"),
  lightboxZoomReset: document.getElementById("lightbox-zoom-reset"),
  lightboxZoomIn: document.getElementById("lightbox-zoom-in"),
  lightboxDownload: document.getElementById("lightbox-download"),
  closeLightboxBtn: document.getElementById("close-lightbox-btn"),
  lightboxStage: document.getElementById("lightbox-stage"),
  lightboxImg: document.getElementById("lightbox-img"),
  confirmBackdrop: document.getElementById("confirm-backdrop"),
  confirmModal: document.getElementById("confirm-modal"),
  confirmTitle: document.getElementById("confirm-title"),
  confirmDesc: document.getElementById("confirm-desc"),
  confirmPreview: document.getElementById("confirm-preview"),
  confirmCancelBtn: document.getElementById("confirm-cancel-btn"),
  confirmOkBtn: document.getElementById("confirm-ok-btn"),
  toastContainer: document.getElementById("toast-container"),
};

function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return d.toLocaleDateString([], { month: "2-digit", day: "2-digit" });
}

function formatMessageTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return hhmm;
  }
  const mmdd = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${mmdd} ${hhmm}`;
  }
  return `${d.getFullYear()}-${mmdd} ${hhmm}`;
}

function formatFullTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildTimeEl(iso, className = "msg-time") {
  const label = formatMessageTime(iso);
  if (!label) return null;
  const t = document.createElement("time");
  t.className = className;
  t.dateTime = iso;
  t.title = formatFullTime(iso);
  t.textContent = label;
  return t;
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function showToast(text, duration = 2600) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = text;
  el.toastContainer.appendChild(node);
  setTimeout(() => node.remove(), duration);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: options.body ? { "Content-Type": "application/json", ...(options.headers || {}) } : options.headers,
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// Theme
function initTheme() {
  const saved = localStorage.getItem("agy_web_theme");
  const prefersLight = window.matchMedia?.("(prefers-color-scheme: light)")?.matches;
  const theme = saved || (prefersLight ? "light" : "dark");
  applyTheme(theme);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("agy_web_theme", theme);
  el.themeColorMeta.setAttribute("content", theme === "light" ? "#ffffff" : "#101217");
}

// Drawer & Config Sheet
function openDrawer() {
  el.sidebar.classList.add("open");
  el.drawerBackdrop.hidden = false;
}

function closeDrawer() {
  el.sidebar.classList.remove("open");
  el.drawerBackdrop.hidden = true;
}

function openConfigSheet() {
  renderConfigSheet();
  el.configSheetBackdrop.hidden = false;
  el.configSheet.hidden = false;
}

function closeConfigSheet() {
  el.configSheetBackdrop.hidden = true;
  el.configSheet.hidden = true;
}

function openQuotaSheet() {
  el.quotaSheetBackdrop.hidden = false;
  el.quotaSheet.hidden = false;
  renderQuotaSheet();
  fetchQuota({ force: !state.quota, silent: true });
}

function closeQuotaSheet() {
  el.quotaSheetBackdrop.hidden = true;
  el.quotaSheet.hidden = true;
}

// Image Lightbox (with pinch, wheel, button zoom & drag pan)
const LIGHTBOX_MIN_SCALE = 0.5;
const LIGHTBOX_MAX_SCALE = 6;
const lightboxState = {
  scale: 1,
  tx: 0,
  ty: 0,
  pointers: new Map(),
  panStart: null,
  pinchPrev: null,
  lastTapTime: 0,
  lastTapX: 0,
  lastTapY: 0,
  moved: false,
};

function clampLightboxPan() {
  if (lightboxState.scale <= 1.001) {
    lightboxState.tx = 0;
    lightboxState.ty = 0;
    return;
  }
  const stageW = el.lightboxStage.clientWidth || window.innerWidth;
  const stageH = el.lightboxStage.clientHeight || window.innerHeight;
  const baseW = el.lightboxImg.offsetWidth || stageW;
  const baseH = el.lightboxImg.offsetHeight || stageH;
  const maxX = Math.max(0, (baseW * lightboxState.scale - stageW) / 2) + 48;
  const maxY = Math.max(0, (baseH * lightboxState.scale - stageH) / 2) + 48;
  lightboxState.tx = Math.max(-maxX, Math.min(maxX, lightboxState.tx));
  lightboxState.ty = Math.max(-maxY, Math.min(maxY, lightboxState.ty));
}

function applyLightboxTransform({ animate = false } = {}) {
  clampLightboxPan();
  el.lightboxImg.classList.toggle("animating", Boolean(animate));
  el.lightboxImg.style.transform = `translate3d(${lightboxState.tx.toFixed(1)}px, ${lightboxState.ty.toFixed(1)}px, 0) scale(${lightboxState.scale.toFixed(3)})`;
  el.lightboxStage.classList.toggle("zoomed", lightboxState.scale > 1.01);
  const pct = Math.round(lightboxState.scale * 100);
  el.lightboxZoomReset.textContent = `${pct}%`;
  el.lightboxZoomOut.disabled = lightboxState.scale <= LIGHTBOX_MIN_SCALE + 0.01;
  el.lightboxZoomIn.disabled = lightboxState.scale >= LIGHTBOX_MAX_SCALE - 0.01;
}

function setLightboxScale(nextScale, { clientX = null, clientY = null, animate = false } = {}) {
  const clamped = Math.max(LIGHTBOX_MIN_SCALE, Math.min(LIGHTBOX_MAX_SCALE, nextScale));
  const prevScale = lightboxState.scale;
  if (Math.abs(clamped - prevScale) < 0.001) {
    applyLightboxTransform({ animate });
    return;
  }
  if (clamped <= 1.001) {
    lightboxState.scale = clamped;
    lightboxState.tx = 0;
    lightboxState.ty = 0;
  } else if (clientX !== null && clientY !== null) {
    const rect = el.lightboxStage.getBoundingClientRect();
    const ox = clientX - (rect.left + rect.width / 2);
    const oy = clientY - (rect.top + rect.height / 2);
    const ratio = clamped / prevScale;
    lightboxState.tx = ox - (ox - lightboxState.tx) * ratio;
    lightboxState.ty = oy - (oy - lightboxState.ty) * ratio;
    lightboxState.scale = clamped;
  } else {
    const ratio = clamped / prevScale;
    lightboxState.tx *= ratio;
    lightboxState.ty *= ratio;
    lightboxState.scale = clamped;
  }
  applyLightboxTransform({ animate });
}

function resetLightboxZoom({ animate = false } = {}) {
  lightboxState.scale = 1;
  lightboxState.tx = 0;
  lightboxState.ty = 0;
  lightboxState.pointers.clear();
  lightboxState.panStart = null;
  lightboxState.pinchPrev = null;
  el.lightboxStage.classList.remove("dragging");
  applyLightboxTransform({ animate });
}

function openLightbox({ src, caption = "", downloadUrl = "" }) {
  if (!src) return;
  el.lightboxImg.src = src;
  el.lightboxImg.alt = caption || "图片预览";
  el.lightboxCaption.textContent = caption || "图片预览";
  if (downloadUrl) {
    el.lightboxDownload.href = downloadUrl;
    el.lightboxDownload.hidden = false;
  } else {
    el.lightboxDownload.href = src;
    el.lightboxDownload.hidden = !src;
  }
  el.lightboxBackdrop.hidden = false;
  resetLightboxZoom({ animate: false });
}

function closeLightbox() {
  el.lightboxBackdrop.hidden = true;
  el.lightboxImg.src = "";
  resetLightboxZoom({ animate: false });
}

// Local File Browser & Viewer
function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fileEntryIconSvg(entry) {
  if (entry.kind === "dir") {
    return '<svg class="file-entry-icon dir" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  }
  const ext = String(entry.ext || "").toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"].includes(ext)) {
    return '<svg class="file-entry-icon img" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5" fill="currentColor" stroke="none"/><path d="m21 16-4.5-4.5a1.5 1.5 0 0 0-2.1 0L7 19"/></svg>';
  }
  if ([".md", ".markdown", ".mdx", ".txt"].includes(ext)) {
    return '<svg class="file-entry-icon doc" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/></svg>';
  }
  return '<svg class="file-entry-icon file" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
}

function updateFileModalViewClass() {
  const fb = state.fileBrowser;
  el.fileModal.dataset.mobileView = fb.mobileView;
  el.fileBackBtn.hidden = fb.mobileView !== "file";
}

function openFileModalShell() {
  state.fileBrowser.open = true;
  el.fileModalBackdrop.hidden = false;
  el.fileModal.hidden = false;
  updateFileModalViewClass();
}

function closeFileModal() {
  state.fileBrowser.open = false;
  el.fileModalBackdrop.hidden = true;
  el.fileModal.hidden = true;
}

function renderFileRootTabs() {
  const fb = state.fileBrowser;
  const roots = fb.roots || [];
  el.fileRootTabs.innerHTML = "";
  if (roots.length <= 1) return;
  const activeRootId = fb.mobileView === "file" && fb.fileData?.rootId
    ? fb.fileData.rootId
    : fb.dirData?.rootId || fb.fileData?.rootId || "";
  for (const r of roots) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `file-root-tab${r.id === activeRootId ? " active" : ""}`;
    btn.textContent = r.label;
    btn.title = r.path;
    btn.addEventListener("click", () => {
      fb.filter = "";
      el.fileFilterInput.value = "";
      fb.mobileView = "dir";
      updateFileModalViewClass();
      loadFileDirectory(r.path);
    });
    el.fileRootTabs.appendChild(btn);
  }
}

function renderFileBreadcrumbs() {
  const fb = state.fileBrowser;
  const source = fb.mobileView === "file" && fb.fileData?.breadcrumbs?.length
    ? fb.fileData
    : fb.dirData || fb.fileData;
  const crumbs = source?.breadcrumbs || [];
  el.fileBreadcrumbs.innerHTML = "";
  if (!crumbs.length) {
    const span = document.createElement("span");
    span.className = "file-crumb current";
    span.textContent = "本地文件";
    el.fileBreadcrumbs.appendChild(span);
    return;
  }
  crumbs.forEach((crumb, idx) => {
    if (idx > 0 && !(idx === 1 && crumbs[0].name === "/")) {
      const sep = document.createElement("span");
      sep.className = "file-crumb-sep";
      sep.textContent = "/";
      el.fileBreadcrumbs.appendChild(sep);
    }
    const isLast = idx === crumbs.length - 1;
    const isCurrentFile = isLast && fb.mobileView === "file" && fb.fileData && crumb.path === fb.fileData.path;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `file-crumb${isLast ? " current" : ""}`;
    btn.textContent = crumb.name;
    btn.title = crumb.path;
    if (!isCurrentFile) {
      btn.addEventListener("click", () => {
        fb.filter = "";
        el.fileFilterInput.value = "";
        fb.mobileView = "dir";
        updateFileModalViewClass();
        loadFileDirectory(crumb.path);
      });
    }
    el.fileBreadcrumbs.appendChild(btn);
  });
  el.fileBreadcrumbs.scrollLeft = el.fileBreadcrumbs.scrollWidth;
}

function renderFileDirectory() {
  const fb = state.fileBrowser;
  el.fileHiddenToggle.classList.toggle("active", fb.showHidden);
  const hiddenCount = fb.dirData?.hiddenCount || 0;
  el.fileHiddenToggle.textContent = hiddenCount > 0 && !fb.showHidden ? `隐藏 (${hiddenCount})` : "隐藏";
  el.fileDirList.innerHTML = "";

  if (fb.dirLoading && !fb.dirData) {
    el.fileDirList.innerHTML = '<div class="file-empty-hint"><span class="spinner"></span><span>正在读取目录…</span></div>';
    return;
  }
  if (fb.dirError) {
    const err = document.createElement("div");
    err.className = "file-error-box";
    err.textContent = fb.dirError;
    el.fileDirList.appendChild(err);
    return;
  }
  const data = fb.dirData;
  if (!data) {
    el.fileDirList.innerHTML = '<div class="file-empty-hint">暂无目录数据</div>';
    return;
  }

  if (data.parentPath) {
    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "file-dir-entry parent";
    upBtn.innerHTML =
      '<svg class="file-entry-icon dir" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>' +
      '<span class="file-entry-name">..</span>' +
      '<span class="file-entry-meta">上级目录</span>';
    upBtn.addEventListener("click", () => {
      fb.filter = "";
      el.fileFilterInput.value = "";
      loadFileDirectory(data.parentPath);
    });
    el.fileDirList.appendChild(upBtn);
  }

  const q = fb.filter.trim().toLowerCase();
  const entries = (data.entries || []).filter((entry) => !q || entry.name.toLowerCase().includes(q));

  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "file-empty-hint";
    empty.textContent = q ? "没有匹配的文件或目录" : "空目录";
    el.fileDirList.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const btn = document.createElement("button");
    btn.type = "button";
    const isActive = entry.kind === "file" && fb.filePath === entry.path;
    btn.className = `file-dir-entry${isActive ? " active" : ""}${entry.hidden ? " is-hidden-item" : ""}`;
    btn.setAttribute("role", "listitem");
    btn.title = entry.path;
    const meta = entry.kind === "dir" ? "目录" : formatFileSize(entry.size);
    btn.innerHTML =
      fileEntryIconSvg(entry) +
      `<span class="file-entry-name">${escapeHtml(entry.name)}</span>` +
      `<span class="file-entry-meta">${escapeHtml(meta)}</span>`;
    btn.addEventListener("click", () => {
      if (entry.kind === "dir") {
        fb.filter = "";
        el.fileFilterInput.value = "";
        loadFileDirectory(entry.path);
      } else {
        openLocalFile(entry.path, { syncDir: false });
      }
    });
    el.fileDirList.appendChild(btn);
  }

  if (data.truncated) {
    const note = document.createElement("div");
    note.className = "file-list-footnote";
    note.textContent = `目录共 ${data.totalCount} 项，已显示前 ${data.entries.length} 项`;
    el.fileDirList.appendChild(note);
  }
}

function scrollToHighlightedLine() {
  const fb = state.fileBrowser;
  if (!fb.lineStart) return;
  const target = el.fileViewerContent.querySelector(`[data-line="${fb.lineStart}"]`);
  if (target) {
    requestAnimationFrame(() => {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }
}

function renderCodeLines(content, language, { lineStart = null, lineEnd = null, wrapLines = false } = {}) {
  const highlightedLines = highlightCodeLines(content, language);
  const table = document.createElement("div");
  table.className = `code-viewer${wrapLines ? " wrap" : ""}`;

  const frag = document.createDocumentFragment();
  for (let idx = 0; idx < highlightedLines.length; idx++) {
    const lineNo = idx + 1;
    const isHit = lineStart && lineNo >= lineStart && lineNo <= (lineEnd || lineStart);
    const row = document.createElement("div");
    row.className = `code-line${isHit ? " highlight" : ""}`;
    row.dataset.line = String(lineNo);

    const numBtn = document.createElement("button");
    numBtn.type = "button";
    numBtn.className = "code-line-no";
    numBtn.textContent = String(lineNo);
    numBtn.title = `复制第 ${lineNo} 行路径引用`;
    numBtn.dataset.copyLine = String(lineNo);

    const codeCell = document.createElement("span");
    codeCell.className = "code-line-text hljs";
    codeCell.innerHTML = highlightedLines[idx];

    row.appendChild(numBtn);
    row.appendChild(codeCell);
    frag.appendChild(row);
  }
  table.appendChild(frag);
  return table;
}

function renderFileViewer() {
  const fb = state.fileBrowser;
  updateFileModalViewClass();
  renderFileRootTabs();
  renderFileBreadcrumbs();

  el.fileWrapBtn.classList.toggle("active", fb.wrapLines);

  if (fb.fileLoading) {
    el.fileViewerToolbar.hidden = true;
    el.fileViewerContent.innerHTML = '<div class="file-empty-hint"><span class="spinner"></span><span>正在加载文件内容…</span></div>';
    return;
  }

  if (fb.fileError) {
    el.fileViewerToolbar.hidden = true;
    el.fileViewerContent.innerHTML = "";
    const box = document.createElement("div");
    box.className = "file-error-box";
    box.textContent = fb.fileError;
    el.fileViewerContent.appendChild(box);
    return;
  }

  const data = fb.fileData;
  if (!data) {
    el.fileViewerToolbar.hidden = true;
    el.fileViewerContent.innerHTML =
      '<div class="file-empty-hint">' +
      "<span>从左侧选择一个文件预览，或直接点击对话里的本地文件链接。</span>" +
      "</div>";
    return;
  }

  el.fileViewerToolbar.hidden = false;
  el.fileViewerName.textContent = data.name;
  el.fileViewerName.title = data.path;

  const infoParts = [];
  if (Number.isFinite(data.size)) infoParts.push(formatFileSize(data.size));
  if (Number.isFinite(data.lineCount)) infoParts.push(`${data.lineCount} 行`);
  if (data.language && data.language !== "text") infoParts.push(data.language);
  el.fileViewerInfo.textContent = infoParts.join(" · ");

  if (fb.lineStart) {
    const label = fb.lineEnd && fb.lineEnd !== fb.lineStart ? `L${fb.lineStart}–${fb.lineEnd}` : `L${fb.lineStart}`;
    el.fileLineJumpBtn.textContent = label;
    el.fileLineJumpBtn.hidden = false;
  } else {
    el.fileLineJumpBtn.hidden = true;
  }

  const supportsToggle = Boolean(data.isMarkdown || data.kind === "svg");
  el.fileModeSwitch.hidden = !supportsToggle;
  if (supportsToggle) {
    el.fileModePreviewBtn.classList.toggle("active", fb.viewMode === "preview");
    el.fileModeSourceBtn.classList.toggle("active", fb.viewMode === "source");
  }

  const isSourceShowing = data.kind === "text"
    ? (!data.isMarkdown || fb.viewMode === "source")
    : (data.kind === "svg" && fb.viewMode === "source");
  el.fileWrapBtn.hidden = !isSourceShowing;
  el.fileDownloadBtn.href = data.downloadUrl || data.rawUrl || "#";
  el.fileDownloadBtn.setAttribute("download", data.name || "");

  el.fileViewerContent.innerHTML = "";

  if (data.truncated) {
    const banner = document.createElement("div");
    banner.className = "file-truncated-banner";
    banner.textContent = `文件较大（${formatFileSize(data.size)}），当前仅预览前 ${formatFileSize(data.maxTextBytes || 512 * 1024)}，可点击右上角下载完整原文件。`;
    el.fileViewerContent.appendChild(banner);
  }

  if (data.kind === "image" || (data.kind === "svg" && fb.viewMode === "preview")) {
    const stage = document.createElement("div");
    stage.className = "file-image-stage";
    const img = document.createElement("img");
    img.src = data.rawUrl;
    img.alt = data.name;
    img.title = "点击全屏缩放查看";
    img.addEventListener("click", () => {
      openLightbox({ src: data.rawUrl, caption: data.displayPath || data.name, downloadUrl: data.downloadUrl });
    });
    const hint = document.createElement("div");
    hint.className = "file-image-hint";
    hint.textContent = "点击图片全屏查看，支持双指捏合 / 滚轮缩放";
    stage.appendChild(img);
    stage.appendChild(hint);
    el.fileViewerContent.appendChild(stage);
    return;
  }

  if (data.kind === "pdf") {
    const box = document.createElement("div");
    box.className = "file-binary-card";
    box.innerHTML =
      `<div class="file-binary-title">PDF 文档：${escapeHtml(data.name)}</div>` +
      `<div class="file-binary-meta">${escapeHtml(formatFileSize(data.size))}</div>` +
      `<div class="file-binary-actions">` +
      `<a class="primary-btn" href="${escapeHtml(data.rawUrl)}" target="_blank" rel="noopener noreferrer">新标签查看 PDF</a>` +
      `<a class="secondary-btn" href="${escapeHtml(data.downloadUrl)}" download="${escapeHtml(data.name)}">下载文件</a>` +
      `</div>`;
    el.fileViewerContent.appendChild(box);
    return;
  }

  if (data.kind === "binary") {
    const box = document.createElement("div");
    box.className = "file-binary-card";
    box.innerHTML =
      `<div class="file-binary-title">二进制文件不支持文本预览</div>` +
      `<div class="file-binary-meta">${escapeHtml(data.displayPath || data.name)} · ${escapeHtml(formatFileSize(data.size))}</div>` +
      `<div class="file-binary-actions">` +
      `<a class="primary-btn" href="${escapeHtml(data.downloadUrl)}" download="${escapeHtml(data.name)}">下载文件</a>` +
      `</div>`;
    el.fileViewerContent.appendChild(box);
    return;
  }

  if (data.isMarkdown && fb.viewMode === "preview") {
    const article = document.createElement("article");
    article.className = "file-md-preview md";
    article.innerHTML = renderMarkdown(data.content || "", { basePath: data.parentPath || data.path });
    el.fileViewerContent.appendChild(article);
    return;
  }

  const codeViewer = renderCodeLines(data.content || "", data.language || "text", {
    lineStart: fb.lineStart,
    lineEnd: fb.lineEnd,
    wrapLines: fb.wrapLines,
  });
  el.fileViewerContent.appendChild(codeViewer);
  scrollToHighlightedLine();
}

async function loadFileDirectory(dirPath = "") {
  const fb = state.fileBrowser;
  fb.dirLoading = true;
  fb.dirError = "";
  renderFileDirectory();
  try {
    const qs = new URLSearchParams();
    if (dirPath) qs.set("path", dirPath);
    if (fb.showHidden) qs.set("showHidden", "1");
    const data = await api(`/api/files/list?${qs.toString()}`);
    fb.dirPath = data.path;
    fb.dirData = data;
    if (Array.isArray(data.roots) && data.roots.length) fb.roots = data.roots;
  } catch (err) {
    fb.dirError = err.message || "无法读取目录";
  } finally {
    fb.dirLoading = false;
    renderFileDirectory();
    renderFileRootTabs();
    renderFileBreadcrumbs();
  }
}

async function openFileBrowser({ dirPath = "" } = {}) {
  const fb = state.fileBrowser;
  fb.mobileView = "dir";
  openFileModalShell();
  const targetDir = dirPath || fb.dirPath || state.snapshot?.cwd || state.defaultCwd || "";
  await loadFileDirectory(targetDir);
  renderFileViewer();
}

async function openLocalFile(filePath, { lineStart = null, lineEnd = null, basePath = "", syncDir = true } = {}) {
  if (!filePath) return;
  const fb = state.fileBrowser;
  const seq = ++fb.requestSeq;
  fb.mobileView = "file";
  fb.filePath = filePath;
  fb.fileLoading = true;
  fb.fileError = "";
  fb.lineStart = Number.isInteger(lineStart) && lineStart > 0 ? lineStart : null;
  fb.lineEnd = Number.isInteger(lineEnd) && lineEnd >= (fb.lineStart || 1) ? lineEnd : fb.lineStart;
  openFileModalShell();
  renderFileViewer();

  try {
    const qs = new URLSearchParams({ path: filePath });
    if (basePath) qs.set("base", basePath);
    const data = await api(`/api/files/read?${qs.toString()}`);
    if (seq !== fb.requestSeq) return;

    if (data.kind === "directory") {
      fb.fileLoading = false;
      fb.fileData = null;
      fb.filePath = "";
      fb.mobileView = "dir";
      updateFileModalViewClass();
      await loadFileDirectory(data.path);
      renderFileViewer();
      return;
    }

    fb.filePath = data.path;
    fb.fileData = data;
    if (Array.isArray(data.roots) && data.roots.length) fb.roots = data.roots;

    // Default to source view when jumping to a specific line range; otherwise preview Markdown/SVG.
    if (data.isMarkdown || data.kind === "svg") {
      fb.viewMode = fb.lineStart ? "source" : "preview";
    } else {
      fb.viewMode = "source";
    }
    fb.fileLoading = false;
    renderFileViewer();

    if (syncDir && data.parentPath && fb.dirPath !== data.parentPath) {
      loadFileDirectory(data.parentPath);
    } else {
      renderFileDirectory();
    }
  } catch (err) {
    if (seq !== fb.requestSeq) return;
    fb.fileLoading = false;
    fb.fileData = null;
    fb.fileError = err.message || "无法读取文件";
    renderFileViewer();
  }
}

let activeConfirmResolver = null;

function closeConfirmModal(accepted = false) {
  el.confirmBackdrop.hidden = true;
  el.confirmModal.hidden = true;
  const resolve = activeConfirmResolver;
  activeConfirmResolver = null;
  if (resolve) resolve(accepted);
}

function askConfirm({ title, description, preview = "", confirmText = "确认", danger = false }) {
  if (activeConfirmResolver) closeConfirmModal(false);
  el.confirmTitle.textContent = title;
  el.confirmDesc.textContent = description;
  if (preview) {
    el.confirmPreview.textContent = preview.length > 220 ? `${preview.slice(0, 220)}…` : preview;
    el.confirmPreview.hidden = false;
  } else {
    el.confirmPreview.hidden = true;
  }
  el.confirmOkBtn.textContent = confirmText;
  el.confirmOkBtn.classList.toggle("danger", Boolean(danger));
  el.confirmBackdrop.hidden = false;
  el.confirmModal.hidden = false;
  return new Promise((resolve) => {
    activeConfirmResolver = resolve;
  });
}

// Quota rendering & fetching
function quotaLevel(pct) {
  if (!Number.isFinite(pct)) return "";
  if (pct <= 15) return "danger";
  if (pct <= 35) return "warn";
  return "ok";
}

function formatResetTime(iso) {
  if (!iso) return "满额未消耗";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 0) return "满额未消耗";
  const diffMs = ts - Date.now();
  const d = new Date(ts);
  const absStr = d.toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  if (diffMs <= 60_000) return `即将刷新 · ${absStr}`;
  const totalMin = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (days === 0 && mins > 0) parts.push(`${mins}分钟`);
  return `${parts.join("") || "1分钟"}后刷新 · ${absStr}`;
}

function formatBucketLabel(bucket) {
  const w = String(bucket?.window || "").toLowerCase();
  if (w === "5h") return "5 小时额度";
  if (w === "weekly") return "每周额度";
  return bucket?.name || "剩余额度";
}

function pickPrimaryQuotaGroup(groups) {
  if (!Array.isArray(groups) || !groups.length) return null;
  const modelOpt = (state.snapshot?.configOptions || []).find((o) => o.id === "model");
  const curModel = String(modelOpt?.currentValue || "").toLowerCase();
  if (curModel.includes("claude") || curModel.includes("gpt") || curModel.includes("opus") || curModel.includes("sonnet")) {
    const match = groups.find((g) => /claude|gpt/i.test(g.name));
    if (match) return match;
  }
  return groups.find((g) => /gemini/i.test(g.name)) || groups[0];
}

function renderQuotaSummary() {
  const groups = state.quota?.groups || [];
  const primary = pickPrimaryQuotaGroup(groups);
  if (!primary || !primary.buckets?.length) {
    el.quotaPillText.textContent = state.quotaLoading ? "…" : "--";
    el.quotaBtn.className = "quota-pill";
    el.sidebarQuotaSummary.textContent = state.quotaError ? "查询失败（点此重试）" : state.quotaLoading ? "查询中…" : "点击查询";
    el.sidebarQuotaFill.style.width = "0%";
    el.sidebarQuotaFill.className = "quota-mini-fill";
    return;
  }

  const pcts = primary.buckets.map((b) => b.remainingPercent).filter((n) => Number.isFinite(n));
  const minPct = pcts.length ? Math.min(...pcts) : null;
  const lvl = quotaLevel(minPct);

  el.quotaPillText.textContent = minPct !== null ? `${minPct}%` : "--";
  el.quotaBtn.className = `quota-pill${lvl ? ` ${lvl}` : ""}`;

  const b5h = primary.buckets.find((b) => b.window === "5h");
  const bWeek = primary.buckets.find((b) => b.window === "weekly");
  const shortName = /gemini/i.test(primary.name) ? "Gemini" : /claude|gpt/i.test(primary.name) ? "Claude/GPT" : primary.name;
  const bits = [];
  if (b5h && Number.isFinite(b5h.remainingPercent)) bits.push(`5h ${b5h.remainingPercent}%`);
  if (bWeek && Number.isFinite(bWeek.remainingPercent)) bits.push(`周 ${bWeek.remainingPercent}%`);
  el.sidebarQuotaSummary.textContent = bits.length ? `${shortName} · ${bits.join(" / ")}` : `${shortName} ${minPct ?? "--"}%`;
  el.sidebarQuotaFill.style.width = `${minPct ?? 0}%`;
  el.sidebarQuotaFill.className = `quota-mini-fill${lvl === "warn" || lvl === "danger" ? ` ${lvl}` : ""}`;
}

function renderQuotaSheet() {
  el.refreshQuotaBtn.classList.toggle("spinning", state.quotaLoading);
  el.refreshQuotaBtn.disabled = state.quotaLoading;
  el.quotaSheetBody.innerHTML = "";

  if (state.quotaError) {
    const errDiv = document.createElement("div");
    errDiv.className = "quota-error";
    errDiv.textContent = state.quotaError;
    el.quotaSheetBody.appendChild(errDiv);
  }

  const groups = state.quota?.groups || [];
  if (!groups.length) {
    const info = document.createElement("div");
    info.className = "quota-footnote";
    info.textContent = state.quotaLoading ? "正在从 Antigravity 查询账号剩余额度…" : "暂无额度数据，点右上角刷新试试。";
    el.quotaSheetBody.appendChild(info);
    return;
  }

  for (const group of groups) {
    const card = document.createElement("div");
    card.className = "quota-group-card";

    const title = document.createElement("div");
    title.className = "quota-group-title";
    title.textContent = group.name;
    card.appendChild(title);

    if (group.description) {
      const models = document.createElement("div");
      models.className = "quota-group-models";
      models.textContent = group.description.replace(/^Models within this group:\s*/i, "包含模型：");
      card.appendChild(models);
    }

    for (const bucket of group.buckets || []) {
      const wrap = document.createElement("div");
      wrap.className = "quota-bucket";

      const pct = Number.isFinite(bucket.remainingPercent) ? bucket.remainingPercent : 0;
      const lvl = quotaLevel(bucket.remainingPercent);

      const row = document.createElement("div");
      row.className = "quota-bucket-row";
      const nameSpan = document.createElement("span");
      nameSpan.className = "quota-bucket-name";
      nameSpan.textContent = formatBucketLabel(bucket);
      const pctSpan = document.createElement("span");
      pctSpan.className = `quota-bucket-pct${lvl === "warn" || lvl === "danger" ? ` ${lvl}` : ""}`;
      pctSpan.textContent = Number.isFinite(bucket.remainingPercent) ? `${bucket.remainingPercent}%` : "--";
      row.appendChild(nameSpan);
      row.appendChild(pctSpan);

      const track = document.createElement("div");
      track.className = "quota-bar-track";
      const fill = document.createElement("div");
      fill.className = `quota-bar-fill${lvl === "warn" || lvl === "danger" ? ` ${lvl}` : ""}`;
      fill.style.width = `${pct}%`;
      track.appendChild(fill);

      const meta = document.createElement("div");
      meta.className = "quota-bucket-meta";
      meta.textContent = formatResetTime(bucket.resetTime);

      wrap.appendChild(row);
      wrap.appendChild(track);
      wrap.appendChild(meta);
      card.appendChild(wrap);
    }

    el.quotaSheetBody.appendChild(card);
  }

  const foot = document.createElement("div");
  foot.className = "quota-footnote";
  const updated = state.quota?.fetchedAt
    ? new Date(state.quota.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "";
  foot.textContent = `${updated ? `更新于 ${updated} · ` : ""}同组模型共享 5 小时与每周额度，点击右上角可手动刷新。`;
  el.quotaSheetBody.appendChild(foot);
}

async function fetchQuota({ force = false, silent = true } = {}) {
  if (state.quotaLoading) return;
  state.quotaLoading = true;
  state.quotaError = "";
  renderQuotaSummary();
  if (!el.quotaSheet.hidden) renderQuotaSheet();
  try {
    const data = await api(`/api/quota${force ? "?refresh=1" : ""}`);
    state.quota = data.quota || null;
  } catch (err) {
    state.quotaError = err.message || "查询额度失败";
    if (!silent) showToast(`查询额度失败：${state.quotaError}`);
  } finally {
    state.quotaLoading = false;
    renderQuotaSummary();
    if (!el.quotaSheet.hidden) renderQuotaSheet();
  }
}

// Plan checklist rendering
const DISMISSED_DOCKS_KEY = "agy_web_dismissed_docks";
const DISMISSED_DOCKS_MAX = 80;

function readDismissedDocksStore() {
  try {
    const raw = localStorage.getItem(DISMISSED_DOCKS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDismissedDocksStore(store) {
  try {
    const entries = Object.entries(store);
    if (entries.length > DISMISSED_DOCKS_MAX) {
      entries.sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
      store = Object.fromEntries(entries.slice(0, DISMISSED_DOCKS_MAX));
    }
    localStorage.setItem(DISMISSED_DOCKS_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function loadDismissedDocksForSession(sessionId) {
  if (!sessionId) {
    state.planDismissedSig = "";
    state.activityDismissedSig = "";
    return;
  }
  const entry = readDismissedDocksStore()[sessionId];
  state.planDismissedSig = typeof entry?.plan === "string" ? entry.plan : "";
  state.activityDismissedSig = typeof entry?.activity === "string" ? entry.activity : "";
}

function saveDismissedDockSig(sessionId, key, sig) {
  if (!sessionId || (key !== "plan" && key !== "activity")) return;
  const store = readDismissedDocksStore();
  const prev = store[sessionId] && typeof store[sessionId] === "object" ? store[sessionId] : {};
  const next = { ...prev, ts: Date.now() };
  if (sig) next[key] = sig;
  else delete next[key];
  if (!next.plan && !next.activity) {
    delete store[sessionId];
  } else {
    store[sessionId] = next;
  }
  writeDismissedDocksStore(store);
}

function clearDismissedDocksForSession(sessionId) {
  if (!sessionId) return;
  const store = readDismissedDocksStore();
  if (sessionId in store) {
    delete store[sessionId];
    writeDismissedDocksStore(store);
  }
}

function normalizePlanStatus(raw) {
  const s = String(raw || "pending").toLowerCase();
  if (s === "done" || s === "completed") return "completed";
  if (s === "in_progress" || s === "running") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped") return "skipped";
  return "pending";
}

function planStatusIcon(status) {
  if (status === "completed") return "✓";
  if (status === "in_progress") return "●";
  if (status === "failed") return "✕";
  if (status === "skipped") return "–";
  return "○";
}

function renderPlan() {
  const entries = Array.isArray(state.snapshot?.plan) ? state.snapshot.plan : [];
  if (!entries.length) {
    el.planDock.hidden = true;
    el.planDock.innerHTML = "";
    return;
  }

  const normalized = entries.map((e) => ({
    text: String(e?.content || e?.title || "").trim() || "未命名步骤",
    status: normalizePlanStatus(e?.status),
  }));
  const doneCount = normalized.filter((e) => e.status === "completed").length;
  const skippedCount = normalized.filter((e) => e.status === "skipped").length;
  const active = normalized.find((e) => e.status === "in_progress");
  const allDone = doneCount + skippedCount === normalized.length;
  const pct = Math.round(((doneCount + skippedCount) / normalized.length) * 100);
  const sig = normalized.map((e) => `${e.status}:${e.text}`).join("|");

  // Allow dismissing a finished checklist; any new or active plan automatically reappears.
  if (allDone && state.planDismissedSig === sig) {
    el.planDock.hidden = true;
    return;
  }
  if (!allDone && state.planDismissedSig) {
    state.planDismissedSig = "";
    saveDismissedDockSig(state.currentSessionId, "plan", "");
  }

  let details = el.planDock.querySelector("details.plan-card");
  if (!details) {
    el.planDock.innerHTML = "";
    details = document.createElement("details");
    details.className = "plan-card";
    details.open = state.planOpen;
    details.addEventListener("toggle", () => {
      state.planOpen = details.open;
    });
    const summary = document.createElement("summary");
    const progress = document.createElement("div");
    progress.className = "plan-progress-track";
    progress.innerHTML = '<div class="plan-progress-fill"></div>';
    const list = document.createElement("ul");
    list.className = "plan-list";
    details.appendChild(summary);
    details.appendChild(progress);
    details.appendChild(list);
    el.planDock.appendChild(details);
  }

  const summary = details.querySelector("summary");
  const indicator = active
    ? '<span class="pulse-dot"></span>'
    : `<span class="plan-icon" style="color:${allDone ? "var(--success)" : "var(--text-muted)"}">${allDone ? "✓" : "☰"}</span>`;
  const heading = active
    ? active.text
    : allDone
      ? "任务清单已全部完成"
      : normalized.find((e) => e.status === "pending")?.text || "任务清单";
  const dismissHtml = allDone
    ? '<button class="plan-dismiss-btn" type="button" title="收起已完成清单" aria-label="收起已完成清单">×</button>'
    : "";
  summary.innerHTML =
    `${indicator}` +
    `<span class="plan-summary-title">${escapeHtml(heading)}</span>` +
    `<span class="plan-counter">${doneCount} / ${normalized.length}</span>` +
    dismissHtml +
    `<span class="plan-caret">▾</span>`;

  const dismissBtn = summary.querySelector(".plan-dismiss-btn");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      state.planDismissedSig = sig;
      saveDismissedDockSig(state.currentSessionId, "plan", sig);
      el.planDock.hidden = true;
    });
  }

  const fill = details.querySelector(".plan-progress-fill");
  if (fill) {
    fill.style.width = `${pct}%`;
    fill.classList.toggle("done", allDone);
  }

  const list = details.querySelector(".plan-list");
  list.innerHTML = "";
  for (const item of normalized) {
    const li = document.createElement("li");
    li.className = `plan-entry ${item.status}`;
    const icon = document.createElement("span");
    icon.className = "plan-icon";
    icon.textContent = planStatusIcon(item.status);
    const text = document.createElement("span");
    text.className = "plan-entry-text";
    text.textContent = item.text;
    li.appendChild(icon);
    li.appendChild(text);
    list.appendChild(li);
  }

  el.planDock.hidden = false;
}

// Background tasks & subagents activity dock + detail modal
function formatBytesShort(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDurationShort(startedAt, completedAt = null) {
  const startMs = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(startMs)) return "";
  const endMs = completedAt ? Date.parse(completedAt) : Date.now();
  const sec = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m${s}s` : `${m}m`;
}

function activityStatusLabel(status) {
  if (status === "running") return "运行中";
  if (status === "completed") return "已完成";
  if (status === "failed") return "失败";
  if (status === "stopped") return "已停止";
  return status || "未知";
}

function activityStatusIconHtml(status) {
  if (status === "running") return '<span class="pulse-dot" title="运行中"></span>';
  if (status === "completed") return '<span class="activity-status-icon completed" title="已完成">✓</span>';
  if (status === "failed") return '<span class="activity-status-icon failed" title="失败">✕</span>';
  return '<span class="activity-status-icon stopped" title="已停止">■</span>';
}

function findMatchingSubagentForTool(item) {
  const subs = Array.isArray(state.activity?.subagents) ? state.activity.subagents : [];
  if (!subs.length) return null;
  const args = item?.args && typeof item.args === "object" ? item.args : {};
  const out = typeof item?.output === "string" ? item.output : "";
  const idMatch = out.match(/"conversationId"\s*:\s*"([\w-]+)"/);
  if (idMatch) {
    const byId = subs.find((s) => s.conversationId === idMatch[1]);
    if (byId) return byId;
  }
  const recipient = typeof args.Recipient === "string" ? args.Recipient.trim() : "";
  if (recipient) {
    const byRecipient = subs.find((s) => s.conversationId === recipient);
    if (byRecipient) return byRecipient;
  }
  const role = String(args.Role || "").trim();
  const typeName = String(args.TypeName || "").trim();
  const prompt = String(args.Prompt || "").trim();
  if (role || typeName) {
    const exact = subs.find(
      (s) =>
        (!role || s.role === role) &&
        (!typeName || s.typeName === typeName) &&
        (!prompt || !s.promptPreview || prompt.startsWith(s.promptPreview.replace(/…$/, "").slice(0, 32))),
    );
    if (exact) return exact;
    const byRole = subs.find((s) => (!role || s.role === role) && (!typeName || s.typeName === typeName));
    if (byRole) return byRole;
  }
  return null;
}

function findMatchingTaskForTool(item) {
  const tasks = Array.isArray(state.activity?.tasks) ? state.activity.tasks : [];
  if (!tasks.length) return null;
  const out = typeof item?.output === "string" ? item.output : "";
  const idMatch = out.match(/task id:\s*(?:[^\s/]+\/)?([\w-]+)/i);
  if (idMatch) {
    const byId = tasks.find((t) => t.id === idMatch[1]);
    if (byId) return byId;
  }
  const status = String(item?.status || "").toLowerCase();
  const looksBackground =
    /running as a background task/i.test(out) ||
    !out.trim() ||
    status === "in_progress" ||
    status === "running";
  if (!looksBackground) return null;

  const args = item?.args && typeof item.args === "object" ? item.args : {};
  const summary = String(args.toolSummary || "").trim();
  const cmd = String(args.CommandLine ?? args.command ?? args.cmd ?? "").trim();
  if (summary) {
    const bySummary = tasks.find((t) => t.title === summary);
    if (bySummary) return bySummary;
  }
  if (cmd) {
    const byCmd = tasks.find((t) => t.command && (t.command === cmd || t.command.startsWith(cmd.slice(0, 60))));
    if (byCmd) return byCmd;
  }
  return null;
}

function linkedActivitySignatureForTool(item) {
  const name = String(item?.name || "").toLowerCase();
  if (name === "invoke_subagent" || name === "send_message") {
    const sub = findMatchingSubagentForTool(item);
    return sub ? `sub:${sub.conversationId}:${sub.status}:${sub.stepCount}:${sub.currentActivity}` : "";
  }
  if (name === "run_command" || item?.kind === "execute") {
    const task = findMatchingTaskForTool(item);
    return task ? `task:${task.id}:${task.status}:${task.exitCode}:${task.preview}` : "";
  }
  return "";
}

function refreshLinkedToolCards() {
  const msgs = state.snapshot?.messages;
  if (!Array.isArray(msgs) || !msgs.length) return;
  for (const item of msgs) {
    if (item.type !== "tool") continue;
    const name = String(item.name || "").toLowerCase();
    if (
      name === "invoke_subagent" ||
      name === "send_message" ||
      name === "run_command" ||
      item.kind === "execute"
    ) {
      const node = el.messages.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
      if (!node) continue;
      const nextSig = linkedActivitySignatureForTool(item);
      const prevSig = node.dataset.activitySig || "";
      if (nextSig === prevSig) continue;
      node.dataset.activitySig = nextSig;
      updateItemElement(node, item);
    }
  }
}

function renderActivityDock() {
  const act = state.activity;
  const tasks = Array.isArray(act?.tasks) ? act.tasks : [];
  const subagents = Array.isArray(act?.subagents) ? act.subagents : [];
  const totalCount = tasks.length + subagents.length;

  if (!totalCount) {
    el.activityDock.hidden = true;
    el.activityDock.innerHTML = "";
    return;
  }

  const activeSubs = subagents.filter((s) => s.status === "running");
  const activeTasks = tasks.filter((t) => t.status === "running");
  const activeCount = activeSubs.length + activeTasks.length;
  const allDone = activeCount === 0;
  const sig = JSON.stringify([
    subagents.map((s) => `${s.conversationId}:${s.status}:${s.stepCount}:${s.messageCount}`),
    tasks.map((t) => `${t.id}:${t.status}:${t.exitCode}`),
  ]);

  if (allDone && state.activityDismissedSig === sig) {
    el.activityDock.hidden = true;
    return;
  }
  if (!allDone && state.activityDismissedSig) {
    state.activityDismissedSig = "";
    saveDismissedDockSig(state.currentSessionId, "activity", "");
  }

  let details = el.activityDock.querySelector("details.activity-card");
  if (!details) {
    el.activityDock.innerHTML = "";
    details = document.createElement("details");
    details.className = "activity-card";
    details.open = state.activityOpen;
    details.addEventListener("toggle", () => {
      state.activityOpen = details.open;
    });
    const summary = document.createElement("summary");
    const list = document.createElement("div");
    list.className = "activity-list";
    details.appendChild(summary);
    details.appendChild(list);
    el.activityDock.appendChild(details);
  }
  details.classList.toggle("has-active", !allDone);

  let heading = "";
  if (!allDone) {
    const parts = [];
    if (activeSubs.length) parts.push(`${activeSubs.length} 个子代理`);
    if (activeTasks.length) parts.push(`${activeTasks.length} 个后台任务`);
    if (activeCount === 1) {
      const only = activeSubs[0] || activeTasks[0];
      const detailText = activeSubs[0]
        ? `${only.role}：${only.currentActivity || "运行中…"}`
        : `${only.title}${only.preview ? ` · ${only.preview}` : ""}`;
      heading = `${parts.join(" · ")}运行中 — ${detailText}`;
    } else {
      heading = `${parts.join(" · ")}运行中`;
    }
  } else {
    const parts = [];
    if (subagents.length) parts.push(`${subagents.length} 个子代理`);
    if (tasks.length) parts.push(`${tasks.length} 个后台任务`);
    const anyFailed =
      tasks.some((t) => t.status === "failed") || subagents.some((s) => s.status === "failed");
    heading = `${parts.join(" · ")}${anyFailed ? "已结束（含失败项）" : "已完成"}`;
  }

  const anyFailed =
    tasks.some((t) => t.status === "failed") || subagents.some((s) => s.status === "failed");
  const iconHtml = !allDone
    ? '<span class="pulse-dot"></span>'
    : anyFailed
      ? '<span class="activity-status-icon failed">✕</span>'
      : '<span class="activity-status-icon completed">✓</span>';

  const counterText = !allDone ? `${activeCount} / ${totalCount}` : `共 ${totalCount} 项`;
  const dismissHtml = allDone
    ? '<button class="plan-dismiss-btn" type="button" title="收起后台活动栏" aria-label="收起后台活动栏">×</button>'
    : "";

  const summary = details.querySelector("summary");
  summary.innerHTML =
    `${iconHtml}` +
    `<span class="plan-summary-title" title="${escapeHtml(heading)}">${escapeHtml(heading)}</span>` +
    `<span class="plan-counter">${escapeHtml(counterText)}</span>` +
    `${dismissHtml}` +
    `<span class="plan-caret">▾</span>`;

  const dismissBtn = summary.querySelector(".plan-dismiss-btn");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      state.activityDismissedSig = sig;
      saveDismissedDockSig(state.currentSessionId, "activity", sig);
      el.activityDock.hidden = true;
    });
  }

  const list = details.querySelector(".activity-list");
  list.innerHTML = "";

  for (const sub of subagents) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "activity-row";
    const dur = formatDurationShort(sub.startedAt, sub.completedAt);
    const metaPills = [];
    if (sub.typeName && sub.typeName !== "subagent") {
      metaPills.push(`<span class="tool-meta-pill">${escapeHtml(sub.typeName)}</span>`);
    }
    if (sub.stepCount > 0) {
      metaPills.push(`<span class="tool-meta-pill">${sub.stepCount} 步</span>`);
    }
    if (dur) {
      metaPills.push(`<span>${escapeHtml(dur)}</span>`);
    }
    btn.innerHTML =
      `<div class="activity-row-top">` +
      `${activityStatusIconHtml(sub.status)}` +
      `<span class="tool-badge agent">子代理</span>` +
      `<span class="activity-row-title" title="${escapeHtml(sub.role)}">${escapeHtml(sub.role)}</span>` +
      `<span class="activity-row-meta">${metaPills.join("")}</span>` +
      `</div>` +
      `<div class="activity-row-sub">${escapeHtml(sub.currentActivity || activityStatusLabel(sub.status))}</div>`;
    btn.addEventListener("click", () => openActivityDetail("subagent", sub.conversationId));
    list.appendChild(btn);
  }

  for (const task of tasks) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "activity-row";
    const dur = task.durationText || formatDurationShort(task.startedAt, task.completedAt);
    const metaPills = [];
    if (task.isDaemon) {
      metaPills.push('<span class="tool-meta-pill">常驻</span>');
    }
    if (task.exitCode !== null && task.exitCode !== undefined) {
      metaPills.push(
        `<span class="tool-meta-pill${task.exitCode !== 0 ? " error" : ""}">exit ${task.exitCode}</span>`,
      );
    } else if (task.logBytes > 0) {
      metaPills.push(`<span class="tool-meta-pill">${escapeHtml(formatBytesShort(task.logBytes))}</span>`);
    }
    if (dur) {
      metaPills.push(`<span>${escapeHtml(dur)}</span>`);
    }
    const subLine = task.preview || (task.status === "running" ? "正在后台执行…" : activityStatusLabel(task.status));
    btn.innerHTML =
      `<div class="activity-row-top">` +
      `${activityStatusIconHtml(task.status)}` +
      `<span class="tool-badge exec">后台</span>` +
      `<span class="activity-row-title" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</span>` +
      `<span class="activity-row-meta">${metaPills.join("")}</span>` +
      `</div>` +
      `<div class="activity-row-sub mono">${escapeHtml(subLine)}</div>`;
    btn.addEventListener("click", () => openActivityDetail("task", task.id));
    list.appendChild(btn);
  }

  el.activityDock.hidden = false;
}

function stopActivityDetailTimer() {
  if (state.activityDetail.timer) {
    clearInterval(state.activityDetail.timer);
    state.activityDetail.timer = null;
  }
}

function closeActivityDetail() {
  stopActivityDetailTimer();
  state.activityDetail.open = false;
  state.activityDetail.kind = null;
  state.activityDetail.id = "";
  state.activityDetail.data = null;
  state.activityDetail.error = "";
  el.activitySheet.hidden = true;
  el.activitySheetBackdrop.hidden = true;
}

async function openActivityDetail(kind, id) {
  if (!state.currentSessionId || !kind || !id) return;
  closeConfigSheet();
  closeQuotaSheet();
  stopActivityDetailTimer();

  state.activityDetail.open = true;
  state.activityDetail.kind = kind;
  state.activityDetail.id = id;
  state.activityDetail.data = null;
  state.activityDetail.error = "";
  el.activitySheetTitle.textContent = kind === "subagent" ? "子代理进度" : "后台任务日志";
  el.activitySheetSubtitle.textContent = id;
  el.activitySheet.hidden = false;
  el.activitySheetBackdrop.hidden = false;

  await refreshActivityDetail({ silent: false });
}

async function refreshActivityDetail({ silent = true } = {}) {
  const detail = state.activityDetail;
  if (!detail.open || !state.currentSessionId || !detail.kind || !detail.id) return;
  const seq = ++detail.requestSeq;
  detail.loading = true;
  if (!silent && !detail.data) {
    el.activitySheetBody.innerHTML = '<div class="quota-empty">正在读取实时详情…</div>';
  }
  try {
    const sid = encodeURIComponent(state.currentSessionId);
    const targetId = encodeURIComponent(detail.id);
    const endpoint =
      detail.kind === "subagent"
        ? `/api/sessions/${sid}/subagents/${targetId}`
        : `/api/sessions/${sid}/tasks/${targetId}`;
    const data = await api(endpoint);
    if (seq !== detail.requestSeq || !detail.open) return;
    detail.data = data;
    detail.error = "";
    renderActivityDetailBody();

    const itemStatus = detail.kind === "subagent" ? data.subagent?.status : data.task?.status;
    if (itemStatus === "running") {
      if (!detail.timer) {
        detail.timer = setInterval(() => {
          refreshActivityDetail({ silent: true }).catch(() => {});
        }, 2500);
      }
    } else {
      stopActivityDetailTimer();
    }
  } catch (err) {
    if (seq !== detail.requestSeq || !detail.open) return;
    detail.error = err.message || "读取失败";
    if (!detail.data) {
      el.activitySheetBody.innerHTML = `<div class="quota-error">${escapeHtml(detail.error)}</div>`;
    }
  } finally {
    if (seq === detail.requestSeq) detail.loading = false;
  }
}

function renderActivityDetailBody() {
  const detail = state.activityDetail;
  const data = detail.data;
  if (!data) return;

  const prevBodyScrollTop = el.activitySheetBody.scrollTop;
  const prevLogEl = el.activitySheetBody.querySelector(".activity-log-pre");
  const prevLogScrollTop = prevLogEl ? prevLogEl.scrollTop : 0;
  const keepLogBottom =
    !prevLogEl || prevLogEl.scrollHeight - prevLogEl.scrollTop - prevLogEl.clientHeight < 60;

  el.activitySheetBody.innerHTML = "";

  if (detail.kind === "task") {
    const task = data.task || {};
    el.activitySheetTitle.textContent = task.title || task.id || "后台任务";
    el.activitySheetSubtitle.textContent = task.fullId || task.id || "";

    const metaBar = document.createElement("div");
    metaBar.className = "activity-meta-bar";
    const statusPill = document.createElement("span");
    statusPill.className = `activity-status-pill ${task.status || "running"}`;
    statusPill.innerHTML = `${activityStatusIconHtml(task.status)}<span>${escapeHtml(activityStatusLabel(task.status))}</span>`;
    metaBar.appendChild(statusPill);

    if (task.exitCode !== null && task.exitCode !== undefined) {
      const code = document.createElement("span");
      code.className = `tool-meta-pill${task.exitCode !== 0 ? " error" : ""}`;
      code.textContent = `exit ${task.exitCode}`;
      metaBar.appendChild(code);
    }
    const dur = task.durationText || formatDurationShort(task.startedAt, task.completedAt);
    if (dur) {
      const d = document.createElement("span");
      d.className = "tool-meta-pill";
      d.textContent = `耗时 ${dur}`;
      metaBar.appendChild(d);
    }
    if (data.logBytes > 0) {
      const sz = document.createElement("span");
      sz.className = "tool-meta-pill";
      sz.textContent = `${formatBytesShort(data.logBytes)}${data.truncated ? "（仅尾部 64KB）" : ""}`;
      metaBar.appendChild(sz);
    }
    el.activitySheetBody.appendChild(metaBar);

    if (task.command) {
      const sec = document.createElement("div");
      sec.className = "activity-section";
      const head = document.createElement("div");
      head.className = "activity-section-head";
      head.innerHTML = "<span>命令</span>";
      head.appendChild(makeCopyBtn(task.command));
      const pre = document.createElement("pre");
      pre.className = "tool-pre tool-cmd-pre";
      pre.textContent = `$ ${task.command}`;
      sec.appendChild(head);
      sec.appendChild(pre);
      el.activitySheetBody.appendChild(sec);
    }

    const logText = data.log || data.finalResult || "";
    const logSec = document.createElement("div");
    logSec.className = "activity-section";
    const logHead = document.createElement("div");
    logHead.className = "activity-section-head";
    logHead.innerHTML = `<span>${data.log ? "实时日志" : "结果输出"}</span>`;
    if (logText) logHead.appendChild(makeCopyBtn(logText));
    logSec.appendChild(logHead);

    const logPre = document.createElement("pre");
    logPre.className = "activity-log-pre";
    logPre.textContent = logText || "暂无日志输出…";
    logSec.appendChild(logPre);
    el.activitySheetBody.appendChild(logSec);

    if (keepLogBottom) {
      requestAnimationFrame(() => {
        logPre.scrollTop = logPre.scrollHeight;
      });
    } else if (prevLogEl) {
      logPre.scrollTop = prevLogScrollTop;
    }
    if (prevBodyScrollTop > 0) {
      el.activitySheetBody.scrollTop = prevBodyScrollTop;
    }
    return;
  }

  // Subagent detail view
  const sub = data.subagent || {};
  el.activitySheetTitle.textContent = sub.role || "子代理";
  el.activitySheetSubtitle.textContent = [sub.typeName, sub.model, sub.conversationId?.slice(0, 8)]
    .filter(Boolean)
    .join(" · ");

  const metaBar = document.createElement("div");
  metaBar.className = "activity-meta-bar";
  const statusPill = document.createElement("span");
  statusPill.className = `activity-status-pill ${sub.status || "running"}`;
  statusPill.innerHTML = `${activityStatusIconHtml(sub.status)}<span>${escapeHtml(activityStatusLabel(sub.status))}</span>`;
  metaBar.appendChild(statusPill);

  if (sub.stepCount > 0) {
    const s = document.createElement("span");
    s.className = "tool-meta-pill";
    s.textContent = `${sub.stepCount} 步`;
    metaBar.appendChild(s);
  }
  const dur = formatDurationShort(sub.startedAt, sub.completedAt);
  if (dur) {
    const d = document.createElement("span");
    d.className = "tool-meta-pill";
    d.textContent = `耗时 ${dur}`;
    metaBar.appendChild(d);
  }
  if (sub.conversationId) {
    const copyIdBtn = makeCopyBtn(sub.conversationId);
    copyIdBtn.textContent = "复制 ID";
    metaBar.appendChild(copyIdBtn);
  }
  el.activitySheetBody.appendChild(metaBar);

  if (sub.promptPreview) {
    const sec = document.createElement("div");
    sec.className = "activity-section";
    const head = document.createElement("div");
    head.className = "activity-section-head";
    head.innerHTML = "<span>派发任务</span>";
    const box = document.createElement("div");
    box.className = "activity-event";
    box.textContent = sub.promptPreview;
    sec.appendChild(head);
    sec.appendChild(box);
    el.activitySheetBody.appendChild(sec);
  }

  const replies = Array.isArray(data.replies) ? data.replies : [];
  if (replies.length) {
    const sec = document.createElement("div");
    sec.className = "activity-section";
    const head = document.createElement("div");
    head.className = "activity-section-head";
    head.innerHTML = `<span>已发回主会话的结果（${replies.length}）</span>`;
    sec.appendChild(head);
    for (const r of replies) {
      const card = document.createElement("div");
      card.className = "activity-reply-card";
      if (r.timestamp) {
        const meta = document.createElement("div");
        meta.className = "activity-reply-meta";
        meta.textContent = formatMessageTime(r.timestamp) || r.timestamp;
        card.appendChild(meta);
      }
      const txt = document.createElement("div");
      txt.textContent = r.content || "";
      card.appendChild(txt);
      sec.appendChild(card);
    }
    el.activitySheetBody.appendChild(sec);
  }

  const events = Array.isArray(data.events) ? data.events : [];
  const timelineSec = document.createElement("div");
  timelineSec.className = "activity-section";
  const tlHead = document.createElement("div");
  tlHead.className = "activity-section-head";
  tlHead.innerHTML = `<span>执行轨迹（${events.length}${data.totalEvents > events.length ? ` / 共 ${data.totalEvents}` : ""}）</span>`;
  timelineSec.appendChild(tlHead);

  if (!events.length) {
    const empty = document.createElement("div");
    empty.className = "quota-empty";
    empty.textContent = sub.status === "running" ? "子代理刚启动，正在加载上下文…" : "暂无轨迹记录";
    timelineSec.appendChild(empty);
  } else {
    const list = document.createElement("div");
    list.className = "activity-timeline";
    for (const ev of events) {
      const card = document.createElement("div");
      card.className = "activity-event";
      const timeStr = formatMessageTime(ev.timestamp);
      if (ev.kind === "tool") {
        card.innerHTML =
          `<div class="activity-event-head">` +
          `${activityStatusIconHtml(ev.status || "completed")}` +
          `<span class="tool-badge other">${escapeHtml(ev.toolName || "tool")}</span>` +
          `<span class="activity-event-title">${escapeHtml(ev.title || ev.toolName || "工具调用")}</span>` +
          `${timeStr ? `<span class="activity-event-time">${escapeHtml(timeStr)}</span>` : ""}` +
          `</div>`;
        if (ev.output) {
          const pre = document.createElement("pre");
          pre.className = "activity-event-output";
          pre.textContent = ev.output;
          card.appendChild(pre);
        }
      } else if (ev.kind === "thought") {
        card.innerHTML =
          `<div class="activity-event-head">` +
          `<span class="tool-badge search">思考</span>` +
          `<span class="activity-event-title">推理摘要</span>` +
          `${timeStr ? `<span class="activity-event-time">${escapeHtml(timeStr)}</span>` : ""}` +
          `</div>`;
        const p = document.createElement("div");
        p.className = "activity-event-thought";
        p.textContent = ev.text || "";
        card.appendChild(p);
      } else {
        card.innerHTML =
          `<div class="activity-event-head">` +
          `<span class="tool-badge agent">回复</span>` +
          `<span class="activity-event-title">子代理输出</span>` +
          `${timeStr ? `<span class="activity-event-time">${escapeHtml(timeStr)}</span>` : ""}` +
          `</div>`;
        const p = document.createElement("div");
        p.className = "activity-event-text";
        p.textContent = ev.text || "";
        card.appendChild(p);
      }
      list.appendChild(card);
    }
    timelineSec.appendChild(list);
  }
  el.activitySheetBody.appendChild(timelineSec);
  if (prevBodyScrollTop > 0) {
    el.activitySheetBody.scrollTop = prevBodyScrollTop;
  }
}

// Session list rendering
function renderSessionList() {
  el.sessionList.innerHTML = "";
  if (!state.sessions.length) {
    const empty = document.createElement("div");
    empty.className = "footer-meta";
    empty.style.padding = "12px";
    empty.textContent = "还没有会话，点上方新建一个吧";
    el.sessionList.appendChild(empty);
    return;
  }

  for (const s of state.sessions) {
    const row = document.createElement("div");
    row.className = `session-item${s.sessionId === state.currentSessionId ? " active" : ""}`;
    row.dataset.sessionId = s.sessionId;
    row.setAttribute("role", "listitem");

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "session-item-main";

    const top = document.createElement("div");
    top.className = "session-item-top";
    const title = document.createElement("span");
    title.className = "session-item-title";
    title.textContent = s.title || "未命名对话";
    top.appendChild(title);

    if (s.pendingPermissionsCount > 0) {
      const badge = document.createElement("span");
      badge.className = "badge-perm";
      badge.textContent = `待审批 ${s.pendingPermissionsCount}`;
      top.appendChild(badge);
    }

    const meta = document.createElement("div");
    meta.className = "session-item-meta";
    meta.textContent = formatTime(s.updatedAt);
    if (s.running) {
      const run = document.createElement("span");
      run.className = "badge-running";
      run.textContent = "· 生成中";
      meta.appendChild(run);
    }

    mainBtn.appendChild(top);
    mainBtn.appendChild(meta);
    mainBtn.addEventListener("click", () => {
      closeDrawer();
      selectSession(s.sessionId);
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "session-delete-btn";
    delBtn.title = "删除会话";
    delBtn.setAttribute("aria-label", `删除会话：${s.title || "未命名对话"}`);
    delBtn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
    delBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      deleteSessionItem(s);
    });

    row.appendChild(mainBtn);
    row.appendChild(delBtn);
    el.sessionList.appendChild(row);
  }
}

function renderHeaderMeta() {
  const snap = state.snapshot;
  el.sessionTitle.textContent = snap?.title || "Agy WebUI";

  const opts = snap?.configOptions || [];
  if (!opts.length) {
    el.configPillText.textContent = "默认配置";
  } else {
    const parts = opts.map((opt) => {
      const found = opt.options?.find((o) => o.value === opt.currentValue);
      return found ? found.name : opt.currentValue;
    });
    el.configPillText.textContent = parts.filter(Boolean).join(" · ");
  }

  if (snap?.usage && snap.usage.size > 0) {
    const used = Math.max(0, Number(snap.usage.used) || 0);
    const size = Math.max(1, Number(snap.usage.size) || 1);
    const ratio = Math.max(0, Math.min(1, used / size));
    const pct = Math.round(ratio * 100);
    const tone = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "";
    el.usageBadge.hidden = false;
    el.usageBadge.textContent = `${formatTokens(used)}/${formatTokens(size)} · ${pct}%`;
    el.usageBadge.style.setProperty("--usage-pct", `${(ratio * 100).toFixed(1)}%`);
    el.usageBadge.classList.toggle("warn", tone === "warn");
    el.usageBadge.classList.toggle("danger", tone === "danger");
    el.usageBadge.title = `上下文用量：${used.toLocaleString()} / ${size.toLocaleString()} tokens (${(ratio * 100).toFixed(1)}%)`;
  } else {
    el.usageBadge.hidden = true;
    el.usageBadge.classList.remove("warn", "danger");
  }

  const running = Boolean(snap?.running);
  el.sendBtn.hidden = running;
  el.stopBtn.hidden = !running;
  updateComposerDisabled();
  renderQuotaSummary();
}

function updateComposerDisabled() {
  const hasPendingAtt = state.attachments.some((a) => a.pending);
  el.sendBtn.disabled = state.sending || hasPendingAtt;
}

function setLiveStatus(text) {
  let row = document.getElementById("live-status-row");
  if (!text) {
    if (row) row.remove();
    return;
  }
  if (!row) {
    row = document.createElement("div");
    row.id = "live-status-row";
    row.className = "live-status-row";
    row.innerHTML = '<span class="pulse-dot"></span><span class="live-status-text"></span>';
  }
  row.querySelector(".live-status-text").textContent = text;
  el.messages.appendChild(row);
  if (state.autoScroll) scrollToBottom(false);
}

function renderConfigSheet() {
  el.configSheetBody.innerHTML = "";
  const usage = state.snapshot?.usage;
  if (usage && usage.size > 0) {
    const used = Math.max(0, Number(usage.used) || 0);
    const size = Math.max(1, Number(usage.size) || 1);
    const ratio = Math.max(0, Math.min(1, used / size));
    const pct = Math.round(ratio * 100);
    const tone = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "";
    const card = document.createElement("div");
    card.className = "config-usage-card";
    card.innerHTML =
      `<div class="config-usage-head">` +
      `<span class="config-usage-label">上下文占用</span>` +
      `<span class="config-usage-val${tone ? ` ${tone}` : ""}">${escapeHtml(formatTokens(used))} / ${escapeHtml(formatTokens(size))} (${pct}%)</span>` +
      `</div>` +
      `<div class="config-usage-track" aria-hidden="true">` +
      `<div class="config-usage-fill${tone ? ` ${tone}` : ""}" style="width: ${(ratio * 100).toFixed(1)}%"></div>` +
      `</div>`;
    el.configSheetBody.appendChild(card);
  }

  const opts = state.snapshot?.configOptions || [];
  if (!opts.length) {
    const empty = document.createElement("div");
    empty.textContent = "当前会话暂无可切换参数。";
    el.configSheetBody.appendChild(empty);
    return;
  }

  for (const opt of opts) {
    const group = document.createElement("div");
    group.className = "config-group";

    const label = document.createElement("label");
    label.textContent = opt.name || opt.id;
    label.htmlFor = `cfg-${opt.id}`;

    const select = document.createElement("select");
    select.id = `cfg-${opt.id}`;
    select.className = "config-select";

    for (const choice of opt.options || []) {
      const o = document.createElement("option");
      o.value = choice.value;
      o.textContent = choice.name || choice.value;
      if (choice.value === opt.currentValue) o.selected = true;
      select.appendChild(o);
    }

    const desc = document.createElement("div");
    desc.className = "config-desc";
    const updateDesc = () => {
      const found = (opt.options || []).find((c) => c.value === select.value);
      desc.textContent = found?.description || "";
    };
    updateDesc();

    select.addEventListener("change", async () => {
      updateDesc();
      if (!state.currentSessionId) return;
      try {
        const res = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/config`, {
          method: "POST",
          body: JSON.stringify({ configId: opt.id, value: select.value }),
        });
        if (state.snapshot && Array.isArray(res.configOptions)) {
          state.snapshot.configOptions = res.configOptions;
          renderHeaderMeta();
        }
        showToast(`已切换 ${opt.name || opt.id}`);
      } catch (err) {
        showToast(`切换失败：${err.message}`);
      }
    });

    group.appendChild(label);
    group.appendChild(select);
    group.appendChild(desc);
    el.configSheetBody.appendChild(group);
  }
}

// Readable tool call helpers (paths, diffs, commands, file I/O, MCP)
function shortenPath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  const clean = rawPath.replace(/\\/g, "/");
  const cwd = String(state.snapshot?.cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (cwd && clean.startsWith(`${cwd}/`)) {
    return clean.slice(cwd.length + 1);
  }
  const homeMatch = clean.match(/^\/home\/[^/]+\/(.+)$/);
  if (homeMatch) return `~/${homeMatch[1]}`;
  return clean;
}

function countLines(text) {
  if (!text || typeof text !== "string") return 0;
  return text.replace(/\r\n/g, "\n").split("\n").length;
}

function computeLineDiff(oldText, newText) {
  const oldLines = String(oldText ?? "").replace(/\r\n/g, "\n").split("\n");
  const newLines = String(newText ?? "").replace(/\r\n/g, "\n").split("\n");
  if (oldLines.length === 1 && oldLines[0] === "" && !oldText) oldLines.length = 0;
  if (newLines.length === 1 && newLines[0] === "" && !newText) newLines.length = 0;

  const n = oldLines.length;
  const m = newLines.length;
  // Guard against O(N*M) blowup on huge edits.
  if (n * m > 120_000) {
    const ops = [
      ...oldLines.map((text) => ({ type: "del", text })),
      ...newLines.map((text) => ({ type: "add", text })),
    ];
    return { ops, added: m, removed: n };
  }

  const dp = new Uint32Array((n + 1) * (m + 1));
  const cols = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * cols + j];
        const right = dp[i * cols + (j + 1)];
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "ctx", text: oldLines[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({ type: "del", text: oldLines[i] });
      removed++;
      i++;
    } else {
      ops.push({ type: "add", text: newLines[j] });
      added++;
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "del", text: oldLines[i++] });
    removed++;
  }
  while (j < m) {
    ops.push({ type: "add", text: newLines[j++] });
    added++;
  }
  return { ops, added, removed };
}

function collapseContextOps(ops, keep = 2) {
  const result = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type !== "ctx") {
      result.push(ops[idx++]);
      continue;
    }
    const start = idx;
    while (idx < ops.length && ops[idx].type === "ctx") idx++;
    const run = ops.slice(start, idx);
    const isLeading = start === 0;
    const isTrailing = idx === ops.length;
    if (run.length <= keep * 2 + 2) {
      result.push(...run);
    } else if (isLeading) {
      result.push({ type: "skip", count: run.length - keep });
      result.push(...run.slice(run.length - keep));
    } else if (isTrailing) {
      result.push(...run.slice(0, keep));
      result.push({ type: "skip", count: run.length - keep });
    } else {
      result.push(...run.slice(0, keep));
      result.push({ type: "skip", count: run.length - keep * 2 });
      result.push(...run.slice(run.length - keep));
    }
  }
  return result;
}

function getEditHunks(args) {
  if (!args || typeof args !== "object") return [];
  if (Array.isArray(args.Edits) && args.Edits.length) {
    return args.Edits.map((e) => ({
      target: String(e?.Target ?? e?.target ?? ""),
      replacement: String(e?.Replacement ?? e?.replacement ?? ""),
    }));
  }
  if (typeof args.Target === "string" || typeof args.Replacement === "string") {
    return [{ target: String(args.Target ?? ""), replacement: String(args.Replacement ?? "") }];
  }
  if (typeof args.old_string === "string" || typeof args.new_string === "string") {
    return [{ target: String(args.old_string ?? ""), replacement: String(args.new_string ?? "") }];
  }
  return [];
}

function parseReadOutput(output) {
  const text = String(output || "").replace(/\r\n/g, "\n");
  const m = text.match(/^Showing lines (\d+)-(\d+) of (\d+)\n?/);
  if (m) {
    return {
      header: `L${m[1]}–${m[2]} / ${m[3]} 行`,
      body: text.slice(m[0].length),
    };
  }
  return { header: "", body: text };
}

function parseCommandOutput(output, itemExitCode) {
  let text = String(output || "");
  let exitCode = typeof itemExitCode === "number" ? itemExitCode : null;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.output === "string") text = parsed.output;
        if (exitCode === null && typeof parsed.exit_code === "number") exitCode = parsed.exit_code;
        if (exitCode === null && typeof parsed.exitCode === "number") exitCode = parsed.exitCode;
      }
    } catch {
      // Keep original text.
    }
  }
  text = text.replace(/\r\n/g, "\n");
  const headMatch = text.match(/^Command exited with code (-?\d+)\.\s*(?:\n\s*Command output:\n?)?/);
  if (headMatch) {
    if (exitCode === null) exitCode = Number(headMatch[1]);
    text = text.slice(headMatch[0].length);
  }
  return { exitCode, body: text.replace(/\n+$/, "") };
}

function describeToolCall(item) {
  const name = String(item.name || "").trim().toLowerCase();
  const kind = String(item.kind || "other").toLowerCase();
  const args = item.args && typeof item.args === "object" ? item.args : null;
  const rawPath =
    args?.Path ||
    args?.path ||
    args?.filePath ||
    args?.file_path ||
    item.locations?.[0]?.path ||
    "";

  if (name === "read_file" || (kind === "read" && rawPath)) {
    const short = shortenPath(rawPath) || item.title || "读取文件";
    const parsed = parseReadOutput(item.output);
    let meta = parsed.header;
    if (!meta && (args?.StartLine || args?.EndLine)) {
      meta = `L${args.StartLine || 1}–${args.EndLine || "EOF"}`;
    }
    const startLine = Number.isInteger(args?.StartLine) ? args.StartLine : null;
    const endLine = Number.isInteger(args?.EndLine) ? args.EndLine : startLine;
    return {
      mode: "read",
      badge: "读取",
      badgeClass: "read",
      title: short,
      titleClass: "mono",
      tooltip: rawPath || short,
      metaHtml: meta ? `<span class="tool-meta-pill">${escapeHtml(meta)}</span>` : "",
      rawPath,
      startLine,
      endLine,
    };
  }

  if (name === "edit_file" || (kind === "edit" && getEditHunks(args).length > 0)) {
    const short = shortenPath(rawPath) || item.title || "修改文件";
    const hunks = getEditHunks(args);
    let added = 0;
    let removed = 0;
    for (const h of hunks) {
      const diff = computeLineDiff(h.target, h.replacement);
      added += diff.added;
      removed += diff.removed;
    }
    const statParts = [];
    if (added > 0) statParts.push(`<span class="diff-stat-add">+${added}</span>`);
    if (removed > 0) statParts.push(`<span class="diff-stat-del">-${removed}</span>`);
    if (hunks.length > 1) statParts.push(`<span class="tool-meta-pill">${hunks.length} 处</span>`);
    return {
      mode: "edit",
      badge: "修改",
      badgeClass: "edit",
      title: short,
      titleClass: "mono",
      tooltip: rawPath || short,
      metaHtml: statParts.join(""),
      rawPath,
      hunks,
    };
  }

  if (name === "write_file" || (kind === "edit" && typeof args?.Content === "string")) {
    const short = shortenPath(rawPath) || item.title || "写入文件";
    const content = typeof args?.Content === "string" ? args.Content : (typeof args?.content === "string" ? args.content : "");
    const lines = countLines(content);
    const opLabel = args?.Append ? "追加" : args?.Overwrite ? "覆写" : "新建";
    const meta = lines ? `${opLabel} · ${lines} 行` : opLabel;
    return {
      mode: "write",
      badge: "写入",
      badgeClass: "write",
      title: short,
      titleClass: "mono",
      tooltip: rawPath || short,
      metaHtml: `<span class="tool-meta-pill">${escapeHtml(meta)}</span>`,
      rawPath,
      content,
      opLabel,
      lines,
    };
  }

  const cmdText = args?.CommandLine ?? args?.command ?? args?.cmd ?? "";
  if (name === "run_command" || (kind === "execute" && typeof cmdText === "string" && cmdText.length > 0)) {
    const summaryText = typeof args?.toolSummary === "string" && args.toolSummary.trim()
      ? args.toolSummary.trim()
      : "";
    const firstLine = String(cmdText || item.title || "").trim().split("\n")[0].trim();
    const { exitCode } = parseCommandOutput(item.output, item.exitCode);
    const matchedTask = findMatchingTaskForTool(item);
    let metaHtml = "";
    if (exitCode !== null) {
      const bad = exitCode !== 0;
      metaHtml = `<span class="tool-meta-pill${bad ? " error" : ""}">exit ${exitCode}</span>`;
    } else if (matchedTask) {
      const bad = matchedTask.status === "failed";
      metaHtml = `<span class="tool-meta-pill${bad ? " error" : ""}">${escapeHtml(activityStatusLabel(matchedTask.status))}</span>`;
    }
    return {
      mode: "command",
      badge: matchedTask ? "后台命令" : "命令",
      badgeClass: "exec",
      title: summaryText || firstLine || "执行命令",
      titleClass: summaryText ? "" : "mono",
      tooltip: cmdText || item.title || "",
      metaHtml,
      cmdText: String(cmdText || ""),
      linkedTask: matchedTask,
    };
  }

  if (name === "update_steps" || name === "update_plan" || name === "todowrite" || name === "todo_write") {
    let rawSteps = args?.steps ?? args?.todos ?? args?.entries ?? [];
    if (typeof rawSteps === "string") {
      try { rawSteps = JSON.parse(rawSteps); } catch { rawSteps = []; }
    }
    const steps = Array.isArray(rawSteps)
      ? rawSteps.map((s) => ({
          text: String(s?.title ?? s?.content ?? s?.text ?? "").trim() || "未命名步骤",
          status: normalizePlanStatus(s?.status),
        }))
      : [];
    const done = steps.filter((s) => s.status === "completed").length;
    const active = steps.find((s) => s.status === "in_progress");
    return {
      mode: "steps",
      badge: "清单",
      badgeClass: "agent",
      title: active ? active.text : done === steps.length && steps.length ? "任务清单已完成" : "更新任务清单",
      titleClass: "",
      tooltip: "更新任务清单",
      metaHtml: steps.length ? `<span class="tool-meta-pill">${done} / ${steps.length}</span>` : "",
      steps,
    };
  }

  if (name === "call_mcp_tool") {
    const server = String(args?.ServerName || "").trim();
    const tool = String(args?.ToolName || "").trim();
    const mcpArgs = args?.Arguments && typeof args.Arguments === "object" ? args.Arguments : null;
    const hint = mcpArgs?.name || mcpArgs?.topic || mcpArgs?.query || mcpArgs?.section || mcpArgs?.scope || "";
    const title = [tool || item.title || "MCP 调用", hint ? String(hint) : ""].filter(Boolean).join(" · ");
    return {
      mode: "mcp",
      badge: "MCP",
      badgeClass: "mcp",
      title,
      titleClass: "",
      tooltip: server ? `${server} / ${tool}` : title,
      metaHtml: server ? `<span class="tool-meta-pill">${escapeHtml(server)}</span>` : "",
      server,
      tool,
      mcpArgs,
    };
  }

  if (name === "search_web" || name === "grep_search" || name === "find_by_name" || kind === "search") {
    const q = args?.query || args?.Query || args?.Pattern || item.title || name;
    return {
      mode: "generic",
      badge: "搜索",
      badgeClass: "search",
      title: String(q),
      titleClass: "",
      tooltip: String(q),
      metaHtml: "",
    };
  }

  if (name === "invoke_subagent" || name === "send_message" || name === "manage_subagents") {
    const role = args?.Role || args?.TypeName || args?.Action || item.title || name;
    const linkedSubagent = name === "invoke_subagent" || name === "send_message"
      ? findMatchingSubagentForTool(item)
      : null;
    let metaHtml = "";
    if (linkedSubagent) {
      const label =
        linkedSubagent.status === "running"
          ? `运行中${linkedSubagent.stepCount ? ` · ${linkedSubagent.stepCount}步` : ""}`
          : activityStatusLabel(linkedSubagent.status);
      metaHtml = `<span class="tool-meta-pill${linkedSubagent.status === "failed" ? " error" : ""}">${escapeHtml(label)}</span>`;
    }
    return {
      mode: "generic",
      badge: "子代理",
      badgeClass: "agent",
      title: String(role),
      titleClass: "",
      tooltip: String(role),
      metaHtml,
      linkedSubagent,
    };
  }

  return {
    mode: "generic",
    badge: "工具",
    badgeClass: "other",
    title: item.title || item.name || "工具调用",
    titleClass: "",
    tooltip: item.title || item.name || "",
    metaHtml: item.name && item.title && !item.title.includes(item.name)
      ? `<span class="tool-meta-pill">${escapeHtml(item.name)}</span>`
      : "",
  };
}

const copyResetTimers = new WeakMap();

function fallbackCopyText(rawText) {
  const value = String(rawText ?? "");
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
  const savedRanges = [];
  if (selection && selection.rangeCount > 0) {
    for (let i = 0; i < selection.rangeCount; i++) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.setAttribute("aria-hidden", "true");
  ta.inputMode = "none";
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.width = "2em";
  ta.style.height = "2em";
  ta.style.padding = "0";
  ta.style.border = "0";
  ta.style.outline = "none";
  ta.style.boxShadow = "none";
  ta.style.background = "transparent";
  ta.style.opacity = "0";
  ta.style.fontSize = "16px";
  ta.style.pointerEvents = "none";

  document.body.appendChild(ta);

  let copied = false;
  try {
    const isIOS =
      /iP(ad|hone|od)/i.test(navigator.userAgent || "") ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIOS) {
      ta.contentEditable = "true";
      ta.readOnly = false;
      ta.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(ta);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      ta.setSelectionRange(0, value.length);
    } else {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, value.length);
    }
    copied = Boolean(document.execCommand && document.execCommand("copy"));
  } catch {
    copied = false;
  } finally {
    ta.remove();
    if (selection) {
      try {
        selection.removeAllRanges();
        for (const r of savedRanges) selection.addRange(r);
      } catch {
        // Ignore selection restoration errors.
      }
    }
    if (activeEl && document.contains(activeEl)) {
      try {
        activeEl.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }
  return copied;
}

async function copyTextToClipboard(rawText) {
  const text = String(rawText ?? "");
  if (window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to synchronous execCommand copy below.
    }
  }
  if (fallbackCopyText(text)) return true;
  throw new Error("Clipboard copy failed");
}

function resolveCopyButtonText(btn) {
  if (!btn) return "";
  if (typeof btn.dataset.copy === "string") return btn.dataset.copy;
  const codeEl = btn.closest(".code-block")?.querySelector("pre code");
  return codeEl ? (codeEl.textContent ?? "") : "";
}

function flashCopyButton(btn, labelEl = btn) {
  if (!btn || !labelEl) return;
  const origLabel = btn.dataset.origLabel || labelEl.textContent || "复制";
  btn.dataset.origLabel = origLabel;
  labelEl.textContent = "已复制";
  const prevTimer = copyResetTimers.get(btn);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    labelEl.textContent = origLabel;
    copyResetTimers.delete(btn);
  }, 1400);
  copyResetTimers.set(btn, timer);
}

function makeCopyBtn(rawText) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy-code-btn";
  btn.dataset.copy = rawText;
  btn.textContent = "复制";
  return btn;
}

function makeFileBar(rawPath, pills = [], copyText = null, { startLine = null, endLine = null } = {}) {
  const bar = document.createElement("div");
  bar.className = "tool-file-bar";
  const pathEl = document.createElement("button");
  pathEl.type = "button";
  pathEl.className = `tool-file-path${rawPath ? " clickable" : ""}`;
  pathEl.textContent = shortenPath(rawPath) || rawPath || "";
  pathEl.title = rawPath ? `点击预览文件：${rawPath}` : "";
  if (rawPath) {
    pathEl.dataset.filePath = rawPath;
    if (startLine) pathEl.dataset.lineStart = String(startLine);
    if (endLine) pathEl.dataset.lineEnd = String(endLine);
  }
  bar.appendChild(pathEl);

  const right = document.createElement("div");
  right.className = "tool-file-bar-right";
  for (const p of pills) {
    if (!p) continue;
    const pill = document.createElement("span");
    pill.className = `tool-meta-pill${p.cls ? ` ${p.cls}` : ""}`;
    pill.textContent = p.text;
    right.appendChild(pill);
  }
  if (rawPath) {
    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    viewBtn.className = "copy-code-btn tool-open-file-btn";
    viewBtn.textContent = "查看";
    viewBtn.dataset.filePath = rawPath;
    if (startLine) viewBtn.dataset.lineStart = String(startLine);
    if (endLine) viewBtn.dataset.lineEnd = String(endLine);
    right.appendChild(viewBtn);
  }
  if (typeof copyText === "string" && copyText.length > 0) {
    right.appendChild(makeCopyBtn(copyText));
  }
  bar.appendChild(right);
  return bar;
}

function renderKeyValueArgs(container, obj) {
  const entries = Object.entries(obj || {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (!entries.length) return;
  const kv = document.createElement("div");
  kv.className = "tool-kv-list";
  for (const [k, v] of entries) {
    const row = document.createElement("div");
    row.className = "tool-kv-row";
    const key = document.createElement("span");
    key.className = "tool-kv-key";
    key.textContent = k;
    row.appendChild(key);

    if (typeof v === "string" && (v.includes("\n") || v.length > 140)) {
      const pre = document.createElement("pre");
      pre.className = "tool-pre";
      pre.textContent = v.length > 4000 ? `${v.slice(0, 4000)}\n…(已截断)` : v;
      row.classList.add("block");
      row.appendChild(pre);
    } else if (typeof v === "object") {
      const pre = document.createElement("pre");
      pre.className = "tool-pre";
      const s = JSON.stringify(v, null, 2);
      pre.textContent = s.length > 4000 ? `${s.slice(0, 4000)}\n…(已截断)` : s;
      row.classList.add("block");
      row.appendChild(pre);
    } else {
      const val = document.createElement("span");
      val.className = "tool-kv-val";
      val.textContent = String(v);
      row.appendChild(val);
    }
    kv.appendChild(row);
  }
  container.appendChild(kv);
}

function formatReadableOutput(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return "";
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      // Unwrap common workspace-memory single/multi document payloads for readability.
      if (parsed && Array.isArray(parsed.results) && parsed.results.length > 0 && parsed.results.every((r) => typeof r?.text === "string")) {
        return parsed.results
          .map((r) => {
            const head = [r.scope, r.name, r.section].filter(Boolean).join(" · ");
            return head ? `[${head}]\n${r.text}` : r.text;
          })
          .join("\n\n---\n\n");
      }
      if (parsed && typeof parsed.text === "string" && Object.keys(parsed).length <= 8) {
        const meta = Object.entries(parsed)
          .filter(([k]) => k !== "text")
          .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
          .join(" · ");
        return meta ? `${meta}\n\n${parsed.text}` : parsed.text;
      }
      return JSON.stringify(parsed, null, 2);
    } catch {
      // Keep original text if not valid JSON.
    }
  }
  return String(rawText).replace(/\r\n/g, "\n");
}

function renderToolBody(body, item, info) {
  body.innerHTML = "";
  const isError = item.status === "failed" || item.status === "error";

  if (info.mode === "read") {
    const parsed = parseReadOutput(item.output);
    const pills = parsed.header ? [{ text: parsed.header }] : [];
    body.appendChild(
      makeFileBar(info.rawPath, pills, parsed.body || null, {
        startLine: info.startLine,
        endLine: info.endLine,
      }),
    );
    if (parsed.body) {
      const pre = document.createElement("pre");
      pre.className = `tool-pre tool-code-pre${isError ? " error" : ""}`;
      pre.textContent = parsed.body.length > 8000 ? `${parsed.body.slice(0, 8000)}\n…(已截断)` : parsed.body;
      body.appendChild(pre);
    }
    return;
  }

  if (info.mode === "edit") {
    const hunks = info.hunks || [];
    const pills = hunks.length > 1 ? [{ text: `${hunks.length} 处修改` }] : [];
    body.appendChild(makeFileBar(info.rawPath, pills));

    hunks.forEach((h, idx) => {
      if (hunks.length > 1) {
        const label = document.createElement("div");
        label.className = "tool-section-label";
        label.textContent = `修改 #${idx + 1}`;
        body.appendChild(label);
      }
      const { ops } = computeLineDiff(h.target, h.replacement);
      const compact = collapseContextOps(ops, 2);
      const diffBox = document.createElement("div");
      diffBox.className = "diff-view";
      const maxLines = 180;
      const shown = compact.slice(0, maxLines);
      for (const op of shown) {
        const lineEl = document.createElement("div");
        if (op.type === "skip") {
          lineEl.className = "diff-line skip";
          lineEl.textContent = `⋯ 省略 ${op.count} 行未变更代码 ⋯`;
        } else {
          lineEl.className = `diff-line ${op.type}`;
          const sign = document.createElement("span");
          sign.className = "diff-sign";
          sign.textContent = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
          const code = document.createElement("span");
          code.className = "diff-code";
          code.textContent = op.text || " ";
          lineEl.appendChild(sign);
          lineEl.appendChild(code);
        }
        diffBox.appendChild(lineEl);
      }
      if (compact.length > maxLines) {
        const more = document.createElement("div");
        more.className = "diff-line skip";
        more.textContent = `⋯ 还有 ${compact.length - maxLines} 行已省略 ⋯`;
        diffBox.appendChild(more);
      }
      body.appendChild(diffBox);
    });

    if (item.output && item.output.trim() && item.output.trim() !== "{}") {
      const pre = document.createElement("pre");
      pre.className = `tool-pre${isError ? " error" : ""}`;
      pre.textContent = item.output.length > 4000 ? `${item.output.slice(0, 4000)}\n…(已截断)` : item.output;
      body.appendChild(pre);
    }
    return;
  }

  if (info.mode === "write") {
    const content = info.content || "";
    body.appendChild(
      makeFileBar(
        info.rawPath,
        [{ text: info.opLabel }, info.lines ? { text: `${info.lines} 行` } : null],
        content,
      ),
    );
    if (content) {
      const pre = document.createElement("pre");
      pre.className = "tool-pre tool-code-pre";
      pre.textContent = content.length > 8000 ? `${content.slice(0, 8000)}\n…(已截断，共 ${info.lines} 行)` : content;
      body.appendChild(pre);
    }
    if (item.output && item.output.trim() && item.output.trim() !== "{}") {
      const pre = document.createElement("pre");
      pre.className = `tool-pre${isError ? " error" : ""}`;
      pre.textContent = item.output.length > 4000 ? `${item.output.slice(0, 4000)}\n…(已截断)` : item.output;
      body.appendChild(pre);
    }
    return;
  }

  if (info.mode === "command") {
    if (info.linkedTask) {
      const bar = document.createElement("div");
      bar.className = "tool-activity-bar";
      const left = document.createElement("div");
      left.className = "tool-activity-info";
      left.innerHTML =
        `${activityStatusIconHtml(info.linkedTask.status)}` +
        `<span class="tool-activity-text">${escapeHtml(info.linkedTask.id)}${info.linkedTask.preview ? ` · ${escapeHtml(info.linkedTask.preview)}` : ""}</span>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tool-activity-btn";
      btn.textContent = "查看实时日志";
      btn.addEventListener("click", () => openActivityDetail("task", info.linkedTask.id));
      bar.appendChild(left);
      bar.appendChild(btn);
      body.appendChild(bar);
    }
    if (info.cmdText) {
      const cmdWrap = document.createElement("div");
      cmdWrap.className = "tool-cmd-box";
      const head = document.createElement("div");
      head.className = "tool-subhead";
      head.innerHTML = '<span>命令</span>';
      head.appendChild(makeCopyBtn(info.cmdText));
      const pre = document.createElement("pre");
      pre.className = "tool-pre tool-cmd-pre";
      pre.textContent = `$ ${info.cmdText}`;
      cmdWrap.appendChild(head);
      cmdWrap.appendChild(pre);
      body.appendChild(cmdWrap);
    }
    const parsed = parseCommandOutput(item.output, item.exitCode);
    if (parsed.body || parsed.exitCode !== null) {
      const head = document.createElement("div");
      head.className = "tool-subhead";
      const left = document.createElement("span");
      left.textContent = "输出";
      head.appendChild(left);
      if (parsed.exitCode !== null) {
        const codePill = document.createElement("span");
        codePill.className = `tool-meta-pill${parsed.exitCode !== 0 ? " error" : ""}`;
        codePill.textContent = `exit ${parsed.exitCode}`;
        head.appendChild(codePill);
      }
      body.appendChild(head);
      if (parsed.body) {
        const pre = document.createElement("pre");
        pre.className = `tool-pre${parsed.exitCode !== null && parsed.exitCode !== 0 ? " error" : ""}`;
        pre.textContent = parsed.body.length > 6000 ? `${parsed.body.slice(0, 6000)}\n…(已截断)` : parsed.body;
        body.appendChild(pre);
      }
    }
    return;
  }

  if (info.mode === "steps") {
    const list = document.createElement("ul");
    list.className = "plan-list tool-steps-list";
    for (const s of info.steps || []) {
      const li = document.createElement("li");
      li.className = `plan-entry ${s.status}`;
      const icon = document.createElement("span");
      icon.className = "plan-icon";
      icon.textContent = planStatusIcon(s.status);
      const text = document.createElement("span");
      text.className = "plan-entry-text";
      text.textContent = s.text;
      li.appendChild(icon);
      li.appendChild(text);
      list.appendChild(li);
    }
    body.appendChild(list);
    return;
  }

  if (info.mode === "mcp") {
    if (info.mcpArgs && Object.keys(info.mcpArgs).length) {
      const head = document.createElement("div");
      head.className = "tool-section-label";
      head.textContent = "参数";
      body.appendChild(head);
      renderKeyValueArgs(body, info.mcpArgs);
    }
    if (item.output) {
      const head = document.createElement("div");
      head.className = "tool-section-label";
      head.textContent = "返回";
      body.appendChild(head);
      const formatted = formatReadableOutput(item.output);
      const pre = document.createElement("pre");
      pre.className = `tool-pre${isError ? " error" : ""}`;
      pre.textContent = formatted.length > 6000 ? `${formatted.slice(0, 6000)}\n…(已截断)` : formatted;
      body.appendChild(pre);
    }
    return;
  }

  // Generic tool view
  if (info.linkedSubagent) {
    const sub = info.linkedSubagent;
    const bar = document.createElement("div");
    bar.className = "tool-activity-bar";
    const left = document.createElement("div");
    left.className = "tool-activity-info";
    left.innerHTML =
      `${activityStatusIconHtml(sub.status)}` +
      `<span class="tool-activity-text">${escapeHtml(sub.conversationId.slice(0, 8))} · ${escapeHtml(sub.currentActivity || activityStatusLabel(sub.status))}</span>`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tool-activity-btn";
    btn.textContent = "查看子代理进度";
    btn.addEventListener("click", () => openActivityDetail("subagent", sub.conversationId));
    bar.appendChild(left);
    bar.appendChild(btn);
    body.appendChild(bar);
  }
  if (item.args !== null && item.args !== undefined) {
    const label = document.createElement("div");
    label.className = "tool-section-label";
    label.textContent = "参数";
    body.appendChild(label);
    if (typeof item.args === "object" && !Array.isArray(item.args)) {
      renderKeyValueArgs(body, item.args);
    } else {
      const pre = document.createElement("pre");
      pre.className = "tool-pre";
      pre.textContent = typeof item.args === "string" ? item.args : JSON.stringify(item.args, null, 2);
      body.appendChild(pre);
    }
  }
  if (item.output) {
    const label = document.createElement("div");
    label.className = "tool-section-label";
    label.textContent = "输出";
    body.appendChild(label);
    const formatted = formatReadableOutput(item.output);
    const pre = document.createElement("pre");
    pre.className = `tool-pre${isError ? " error" : ""}`;
    pre.textContent = formatted.length > 6000 ? `${formatted.slice(0, 6000)}\n…(已截断)` : formatted;
    body.appendChild(pre);
  }
}

// Viewport-based on-demand image loader with bounded concurrency
const imageLoader = (() => {
  let observer = null;
  let generation = 0;
  const queued = new Set();
  const inFlight = new Set();
  const loadedUrls = new Set();

  function rememberLoadedUrl(url) {
    if (!url || url.startsWith("data:")) return;
    loadedUrls.add(url);
    if (loadedUrls.size > 400) {
      const first = loadedUrls.values().next().value;
      if (first) loadedUrls.delete(first);
    }
  }

  function markImageLoaded(img) {
    const src = img.dataset.lazySrc || "";
    if (src) rememberLoadedUrl(src);
    img.dataset.lazyState = "loaded";
    img.classList.remove("lazy-img", "lazy-loading", "lazy-error");
    img.classList.add("lazy-loaded");
    if (observer) observer.unobserve(img);
  }

  function ensureObserver() {
    if (observer || typeof IntersectionObserver === "undefined") return observer;
    observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const img = entry.target;
          if (!img.isConnected || img.dataset.lazyState === "loaded") {
            observer.unobserve(img);
            queued.delete(img);
            continue;
          }
          if (entry.isIntersecting) {
            if (img.dataset.lazyState !== "loading" && img.dataset.lazyState !== "error") {
              queued.add(img);
              changed = true;
            }
          } else {
            // Cancel queued (not yet started) images once scrolled out of viewport margin.
            queued.delete(img);
          }
        }
        if (changed) pump();
      },
      {
        root: el.viewport,
        rootMargin: "260px 0px",
        threshold: 0.01,
      },
    );
    return observer;
  }

  function pickClosestQueued() {
    const vpRect = el.viewport.getBoundingClientRect();
    // Bias slightly toward the lower part of the viewport so latest messages appear first.
    const anchorY = vpRect.top + vpRect.height * 0.65;
    let bestImg = null;
    let bestDist = Infinity;
    for (const img of queued) {
      if (!img.isConnected || img.dataset.lazyState === "loaded" || img.dataset.lazyState === "loading") {
        queued.delete(img);
        continue;
      }
      const rect = img.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      const dist = Math.abs(centerY - anchorY);
      if (dist < bestDist) {
        bestDist = dist;
        bestImg = img;
      }
    }
    return bestImg;
  }

  function startLoad(img, gen) {
    const targetSrc = img.dataset.lazySrc;
    if (!targetSrc) return;
    queued.delete(img);
    inFlight.add(img);
    img.dataset.lazyState = "loading";
    img.classList.add("lazy-loading");
    img.classList.remove("lazy-error");

    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      inFlight.delete(img);
    };

    img.onload = () => {
      cleanup();
      if (gen !== generation) return;
      markImageLoaded(img);
      if (state.autoScroll && img.isConnected) {
        scrollToBottom(false);
      }
      pump();
    };

    img.onerror = () => {
      cleanup();
      if (gen !== generation) return;
      img.dataset.lazyState = "error";
      img.classList.remove("lazy-loading");
      img.classList.add("lazy-error");
      img.title = "图片加载失败，点击重试";
      pump();
    };

    img.decoding = "async";
    img.src = targetSrc;
    // Handle synchronous browser cache hits cleanly.
    if (img.complete && img.naturalWidth > 0 && img.currentSrc === targetSrc) {
      img.onload?.();
    }
  }

  function pump() {
    const gen = generation;
    while (inFlight.size < MAX_CONCURRENT_IMAGES && queued.size > 0) {
      const next = pickClosestQueued();
      if (!next) break;
      startLoad(next, gen);
    }
  }

  return {
    reset() {
      generation++;
      queued.clear();
      inFlight.clear();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    },
    isKnownLoaded(url) {
      return Boolean(url && loadedUrls.has(url));
    },
    hydrateCached(root) {
      if (!root) return;
      const imgs = root.querySelectorAll("img[data-lazy-src]");
      for (const img of imgs) {
        const src = img.dataset.lazySrc;
        if (src && loadedUrls.has(src)) {
          img.decoding = "async";
          img.src = src;
          img.dataset.lazyState = "loaded";
          img.classList.remove("lazy-img", "lazy-loading", "lazy-error");
          img.classList.add("lazy-loaded");
        }
      }
    },
    observeContainer(root) {
      if (!root) return;
      const imgs = root.querySelectorAll("img[data-lazy-src]");
      if (!imgs.length) return;
      const obs = ensureObserver();
      let directQueue = false;
      for (const img of imgs) {
        if (img.dataset.lazyState === "loaded" || img.dataset.lazyState === "loading") continue;
        const src = img.dataset.lazySrc;
        if (src && loadedUrls.has(src)) {
          img.decoding = "async";
          img.src = src;
          markImageLoaded(img);
          continue;
        }
        if (obs) {
          obs.observe(img);
        } else {
          queued.add(img);
          directQueue = true;
        }
      }
      if (directQueue) pump();
    },
    loadNow(img) {
      if (!img || !img.dataset.lazySrc) return;
      if (img.dataset.lazyState === "loading") return;
      startLoad(img, generation);
    },
  };
})();

let suppressAutoLoadOlder = false;
let suppressImageObserve = false;

function buildLazyImageEl({ src, alt = "attachment", title = "点击查看大图", eager = false }) {
  const imageEl = document.createElement("img");
  imageEl.alt = alt;
  imageEl.title = title;
  imageEl.decoding = "async";
  if (eager || imageLoader.isKnownLoaded(src)) {
    imageEl.src = src;
    imageEl.className = "clickable lazy-loaded";
    imageEl.dataset.lazySrc = src;
    imageEl.dataset.lazyState = "loaded";
  } else {
    imageEl.src = LAZY_IMAGE_PLACEHOLDER;
    imageEl.dataset.lazySrc = src;
    imageEl.className = "clickable lazy-img";
  }
  return imageEl;
}

// Messages rendering (incremental updates per item ID)
function syncUserMeta(wrap, item) {
  let meta = wrap.querySelector(".msg-user-actions");
  if (!meta) {
    meta = document.createElement("div");
    meta.className = "msg-user-actions";
    wrap.appendChild(meta);
  }
  const existingTime = meta.querySelector("time.msg-time");
  const label = formatMessageTime(item.timestamp);
  if (label) {
    if (existingTime) {
      existingTime.dateTime = item.timestamp;
      existingTime.title = formatFullTime(item.timestamp);
      existingTime.textContent = label;
    } else {
      const t = buildTimeEl(item.timestamp, "msg-time");
      if (t) meta.prepend(t);
    }
  }
  const showCopy = Boolean((item.text || "").trim());
  let copyBtn = meta.querySelector(".copy-msg-btn");
  if (showCopy) {
    if (!copyBtn) {
      copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "msg-action-btn copy-msg-btn";
      copyBtn.title = "复制这条消息内容";
      copyBtn.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
        "<span>复制</span>";
      meta.appendChild(copyBtn);
    }
    copyBtn.dataset.copy = item.text || "";
  } else if (copyBtn) {
    copyBtn.remove();
  }
  if (item.id && item.id !== "__optimistic__" && !meta.querySelector(".rewind-msg-btn")) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "msg-action-btn rewind-msg-btn";
    btn.title = "回溯到此处，清除之后跑偏的上下文";
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>' +
      "<span>回溯</span>";
    btn.addEventListener("click", () => rewindToMessage(wrap.dataset.itemId || item.id));
    meta.appendChild(btn);
  }
}

function buildItemElement(item) {
  const wrap = document.createElement("div");
  wrap.className = "msg-row";
  wrap.dataset.itemId = item.id;
  updateItemElement(wrap, item);
  return wrap;
}

function updateItemElement(wrap, item) {
  if (item.type === "user") {
    let bubble = wrap.querySelector(".msg-user");
    if (bubble && bubble.dataset.rendered === "1") {
      syncUserMeta(wrap, item);
      return;
    }
    if (!bubble) {
      wrap.innerHTML = "";
      bubble = document.createElement("div");
      bubble.className = "msg-user";
      wrap.appendChild(bubble);
    }
    bubble.innerHTML = "";
    const hasImages = Array.isArray(item.images) && item.images.length > 0;
    if (hasImages) {
      const strip = document.createElement("div");
      strip.className = "msg-images";
      const isOptimistic = item.id === "__optimistic__";
      for (const img of item.images) {
        const src = img.url ? img.url : `data:${img.mimeType || "image/png"};base64,${img.data}`;
        const imageEl = buildLazyImageEl({
          src,
          alt: img.filename || "attachment",
          title: "点击查看大图",
          eager: isOptimistic,
        });
        strip.appendChild(imageEl);
      }
      bubble.appendChild(strip);
    }
    const parts = renderUserMessageParts(item.text || "");
    const pendingFiles = Array.isArray(item.pendingFiles) ? item.pendingFiles : [];
    const fileItems = [
      ...parts.files.map((f) => ({ ...f, pending: false })),
      ...pendingFiles.map((f) => ({
        path: "",
        name: f.name || "file",
        sizeLabel: Number.isFinite(f.size) ? formatFileBytes(f.size) : "",
        pending: true,
      })),
    ];
    const hasFiles = fileItems.length > 0;
    if (hasFiles) {
      const fileStrip = document.createElement("div");
      fileStrip.className = "msg-files";
      for (const f of fileItems) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = f.pending ? "msg-file-chip is-pending" : "msg-file-chip";
        if (f.path) {
          chip.dataset.filePath = f.path;
          chip.title = `点击查看工作区文件：${f.path}`;
        } else {
          chip.disabled = true;
          chip.title = f.name;
        }
        chip.innerHTML =
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>' +
          `<span class="msg-file-chip-name">${escapeHtml(f.name)}</span>` +
          (f.sizeLabel ? `<span class="msg-file-chip-meta">${escapeHtml(f.sizeLabel)}</span>` : "");
        fileStrip.appendChild(chip);
      }
      bubble.appendChild(fileStrip);
    }
    let stickerOnly = false;
    if (parts.text) {
      const textDiv = document.createElement("div");
      if (parts.hasMemes) {
        textDiv.className = parts.isStickerOnly ? "msg-user-text meme-sticker-row" : "msg-user-text";
        textDiv.innerHTML = parts.html;
        stickerOnly = parts.isStickerOnly && !hasImages && !hasFiles;
      } else {
        textDiv.textContent = parts.text;
      }
      bubble.appendChild(textDiv);
    }
    bubble.classList.toggle("msg-user-sticker-only", stickerOnly);
    bubble.dataset.rendered = "1";
    syncUserMeta(wrap, item);
    if (!suppressImageObserve) imageLoader.observeContainer(wrap);
    return;
  }

  if (item.type === "divider") {
    wrap.innerHTML = `<div class="msg-divider"><span>${escapeHtml(item.text || "")}</span></div>`;
    return;
  }

  if (item.type === "assistant") {
    const msgs = state.snapshot?.messages || [];
    const msgIdx = msgs.findIndex((m) => m && m.id === item.id);
    if (msgIdx >= 0 && isSyntheticAskQuestionEcho(msgs, msgIdx)) {
      wrap.hidden = true;
      wrap.dataset.askEcho = "1";
      return;
    }
    wrap.hidden = false;
    delete wrap.dataset.askEcho;

    let body = wrap.querySelector(".msg-assistant");
    if (!body) {
      wrap.innerHTML = "";
      body = document.createElement("div");
      body.className = "msg-assistant md";
      wrap.appendChild(body);
    }
    body.classList.toggle("streaming", Boolean(item.streaming));
    body.innerHTML = renderMarkdown(item.text || "", { lazyImages: true });
    imageLoader.hydrateCached(body);
    if (!suppressImageObserve) imageLoader.observeContainer(body);

    const label = formatMessageTime(item.timestamp);
    const showCopy = !item.streaming && Boolean((item.text || "").trim());
    if (label || showCopy) {
      let meta = wrap.querySelector(".msg-assistant-meta");
      if (!meta) {
        meta = document.createElement("div");
        meta.className = "msg-assistant-meta";
        wrap.appendChild(meta);
      }
      let t = meta.querySelector("time.msg-time");
      if (label) {
        if (!t) {
          t = buildTimeEl(item.timestamp, "msg-time");
          if (t) meta.prepend(t);
        } else {
          t.dateTime = item.timestamp;
          t.title = formatFullTime(item.timestamp);
          t.textContent = label;
        }
      }
      let copyBtn = meta.querySelector(".copy-msg-btn");
      if (showCopy) {
        if (!copyBtn) {
          copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "msg-action-btn copy-msg-btn";
          copyBtn.title = "复制整条回复内容";
          copyBtn.innerHTML =
            '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
            "<span>复制</span>";
          meta.appendChild(copyBtn);
        }
        copyBtn.dataset.copy = item.text || "";
      } else if (copyBtn) {
        copyBtn.remove();
      }
    }
    return;
  }

  if (item.type === "thought") {
    let details = wrap.querySelector("details.thought-card");
    if (!details) {
      wrap.innerHTML = "";
      details = document.createElement("details");
      details.className = "thought-card";
      const summary = document.createElement("summary");
      const body = document.createElement("div");
      body.className = "thought-body";
      details.appendChild(summary);
      details.appendChild(body);
      wrap.appendChild(details);
    }
    const summary = details.querySelector("summary");
    const tsLabel = formatMessageTime(item.timestamp);
    const tsHtml = tsLabel
      ? `<time class="card-time" datetime="${escapeHtml(item.timestamp)}" title="${escapeHtml(formatFullTime(item.timestamp))}">${escapeHtml(tsLabel)}</time>`
      : "";
    summary.innerHTML =
      (item.streaming ? '<span class="pulse-dot"></span><span>思考中…</span>' : "<span>💭 思考过程</span>") +
      `<span class="card-summary-spacer"></span>${tsHtml}<span class="card-caret">▾</span>`;
    details.querySelector(".thought-body").textContent = String(item.text || "").trim();
    return;
  }

  if (item.type === "tool") {
    const askPayload = extractAskQuestionPayloadFromItem(item);
    if (askPayload) {
      renderAskQuestionCard(wrap, item, askPayload);
      return;
    }
    let details = wrap.querySelector("details.tool-card");
    if (!details) {
      wrap.innerHTML = "";
      details = document.createElement("details");
      details.className = "tool-card";
      const summary = document.createElement("summary");
      const body = document.createElement("div");
      body.className = "tool-body";
      details.appendChild(summary);
      details.appendChild(body);
      wrap.appendChild(details);
    }
    const rawStatus = String(item.status || "in_progress").toLowerCase();
    const info = describeToolCall(item);
    const linkedStatus = info.linkedTask?.status || info.linkedSubagent?.status || "";
    let status = rawStatus;
    if (linkedStatus === "running") {
      status = "in_progress";
    } else if (linkedStatus === "completed" || linkedStatus === "failed" || linkedStatus === "stopped") {
      status = linkedStatus;
    } else if (
      (status === "in_progress" || status === "running" || status === "pending") &&
      state.snapshot &&
      !state.snapshot.running
    ) {
      status = "completed";
    }
    const statusHtml =
      status === "completed"
        ? '<span class="tool-state completed" title="已完成">✓</span>'
        : status === "failed" || status === "error"
          ? '<span class="tool-state failed" title="失败">✕</span>'
          : status === "stopped"
            ? '<span class="activity-status-icon stopped" title="已停止">■</span>'
            : '<span class="pulse-dot" title="执行中"></span>';
    const tsLabel = formatMessageTime(item.timestamp);
    const tsHtml = tsLabel
      ? `<time class="card-time" datetime="${escapeHtml(item.timestamp)}" title="${escapeHtml(formatFullTime(item.timestamp))}">${escapeHtml(tsLabel)}</time>`
      : "";

    const summary = details.querySelector("summary");
    summary.innerHTML =
      `${statusHtml}` +
      `<span class="tool-badge ${escapeHtml(info.badgeClass)}">${escapeHtml(info.badge)}</span>` +
      `<span class="tool-title${info.titleClass ? ` ${info.titleClass}` : ""}" title="${escapeHtml(info.tooltip)}">${escapeHtml(info.title)}</span>` +
      `<span class="tool-summary-right">${info.metaHtml}${tsHtml}<span class="card-caret">▾</span></span>`;

    const body = details.querySelector(".tool-body");
    renderToolBody(body, item, info);
    wrap.dataset.activitySig = linkedActivitySignatureForTool(item);
    return;
  }

  if (item.type === "error") {
    const tsLabel = formatMessageTime(item.timestamp);
    const tsHtml = tsLabel
      ? `<div class="msg-assistant-meta"><time class="msg-time" datetime="${escapeHtml(item.timestamp)}" title="${escapeHtml(formatFullTime(item.timestamp))}">${escapeHtml(tsLabel)}</time></div>`
      : "";
    wrap.innerHTML = `<div class="msg-error">${escapeHtml(item.text || "发生错误")}</div>${tsHtml}`;
  }
}

function getOrCreateAskQuestionDraft(itemId, questions) {
  const existing = state.askQuestionDrafts.get(itemId);
  if (Array.isArray(existing) && existing.length === questions.length) {
    return existing;
  }
  const fresh = createAskQuestionDraft(questions);
  state.askQuestionDrafts.set(itemId, fresh);
  return fresh;
}

function refreshAskQuestionCards() {
  const msgs = state.snapshot?.messages || [];
  if (!msgs.length) return;
  for (const item of msgs) {
    if (!item || item.type !== "tool") continue;
    if (!extractAskQuestionPayloadFromItem(item)) continue;
    const node = el.messages.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
    if (node) updateItemElement(node, item);
  }
}

function renderAskQuestionCard(wrap, item, askPayload) {
  const questions = askPayload.questions || [];
  const aqState = getAskQuestionState(state.snapshot?.messages || [], item.id, {
    running: Boolean(state.snapshot?.running),
    sending: Boolean(state.sending),
  });
  const tsLabel = formatMessageTime(item.timestamp);
  const tsHtml = tsLabel
    ? `<time class="card-time" datetime="${escapeHtml(item.timestamp)}" title="${escapeHtml(formatFullTime(item.timestamp))}">${escapeHtml(tsLabel)}</time>`
    : "";

  const stateSig = `${item.id}|${aqState.active ? 1 : 0}|${aqState.answered ? 1 : 0}|${aqState.waitingTurnEnd ? 1 : 0}|${questions.length}`;
  if (wrap.dataset.askStateSig === stateSig && (wrap.querySelector(".ask-question-card") || wrap.querySelector(".ask-question-archived"))) {
    return;
  }
  wrap.dataset.askStateSig = stateSig;

  if (aqState.answered) {
    state.askQuestionDrafts.delete(item.id);
    wrap.innerHTML = "";
    const details = document.createElement("details");
    details.className = "tool-card ask-question-archived";
    const summary = document.createElement("summary");
    const firstTitle = questions[0]?.question || "互动提问";
    const summaryTitle = questions.length > 1 ? `${questions.length} 个问题 · ${firstTitle}` : firstTitle;
    summary.innerHTML =
      '<span class="tool-state completed" title="已回复">✓</span>' +
      '<span class="tool-badge tool-badge-ask">提问</span>' +
      `<span class="tool-title" title="${escapeHtml(summaryTitle)}">${escapeHtml(summaryTitle)}</span>` +
      `<span class="tool-summary-right"><span class="ask-archived-status">已回复</span>${tsHtml}<span class="card-caret">▾</span></span>`;

    const body = document.createElement("div");
    body.className = "tool-body ask-archived-body";
    questions.forEach((q, qIdx) => {
      const qWrap = document.createElement("div");
      qWrap.className = "ask-archived-q";
      const qTitle = document.createElement("div");
      qTitle.className = "ask-archived-q-title";
      qTitle.textContent = `${questions.length > 1 ? `${qIdx + 1}. ` : ""}${q.question}${q.isMultiSelect ? "（可多选）" : ""}`;
      qWrap.appendChild(qTitle);
      if (q.options.length) {
        const ul = document.createElement("ul");
        ul.className = "ask-archived-options";
        q.options.forEach((rawOpt, optIdx) => {
          const parsed = parseOptionLabel(rawOpt);
          const li = document.createElement("li");
          li.textContent = `[${optIdx + 1}] ${parsed.label}${parsed.recommended ? "（推荐）" : ""}`;
          ul.appendChild(li);
        });
        qWrap.appendChild(ul);
      }
      body.appendChild(qWrap);
    });
    details.appendChild(summary);
    details.appendChild(body);
    wrap.appendChild(details);
    return;
  }

  const draft = getOrCreateAskQuestionDraft(item.id, questions);
  const interactive = aqState.active;

  wrap.innerHTML = "";
  const card = document.createElement("div");
  card.className = `ask-question-card${interactive ? "" : " is-waiting"}`;

  const header = document.createElement("div");
  header.className = "ask-q-header";
  const titleText = questions.length > 1 ? `请回答以下问题（共 ${questions.length} 题）` : "需要你的选择";
  const statusPillText = state.sending ? "正在提交…" : interactive ? "待回答" : "加载中…";
  header.innerHTML =
    `<div class="ask-q-header-left"><span class="ask-q-icon" aria-hidden="true">?</span><span class="ask-q-heading">${escapeHtml(titleText)}</span></div>` +
    `<div class="ask-q-header-right"><span class="ask-q-status-pill${interactive ? " active" : ""}">${escapeHtml(statusPillText)}</span>${tsHtml}</div>`;
  card.appendChild(header);

  const listEl = document.createElement("div");
  listEl.className = "ask-q-list";

  const footer = document.createElement("div");
  footer.className = "ask-q-footer";
  const hint = document.createElement("span");
  hint.className = "ask-q-hint";
  hint.textContent = interactive ? "点选后提交，或直接在下方输入框自由回复" : "等待问题加载完成…";
  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "ask-q-submit";

  const syncSubmitState = () => {
    const v = validateAskQuestionDraft(questions, draft);
    submitBtn.disabled = !interactive || !v.complete;
    if (state.sending) {
      submitBtn.textContent = "正在提交…";
    } else if (v.complete) {
      submitBtn.textContent = questions.length > 1 ? "提交全部回答" : "提交回答";
    } else if (questions.length > 1) {
      submitBtn.textContent = `已选 ${v.answeredCount}/${v.totalCount} 题`;
    } else {
      submitBtn.textContent = "请选择或填写回答";
    }
  };

  const triggerSubmit = async () => {
    if (!interactive || state.sending) return;
    const v = validateAskQuestionDraft(questions, draft);
    if (!v.complete) {
      showToast("请先完成所有问题的选择或填写自定义回答");
      return;
    }
    const answerText = formatAskQuestionAnswer(questions, draft);
    if (!answerText.trim()) return;
    const ok = await sendPromptPayload({ text: answerText, images: [], clearComposer: false });
    if (ok) {
      state.askQuestionDrafts.delete(item.id);
    }
  };

  submitBtn.addEventListener("click", triggerSubmit);

  questions.forEach((q, qIdx) => {
    const entry = draft[qIdx];
    const block = document.createElement("div");
    block.className = "ask-q-block";

    const qHead = document.createElement("div");
    qHead.className = "ask-q-question";
    const numPrefix = questions.length > 1 ? `<span class="ask-q-num">${qIdx + 1}.</span>` : "";
    const multiBadge = q.isMultiSelect ? '<span class="ask-q-multi-tag">可多选</span>' : "";
    qHead.innerHTML = `${numPrefix}<span class="ask-q-question-text">${escapeHtml(q.question)}</span>${multiBadge}`;
    block.appendChild(qHead);

    const optsEl = document.createElement("div");
    optsEl.className = "ask-q-options";
    optsEl.setAttribute("role", q.isMultiSelect ? "group" : "radiogroup");

    const optionButtons = [];
    let otherBtn = null;
    let otherInputWrap = null;
    let otherInput = null;

    const syncQuestionDom = () => {
      optionButtons.forEach((btn, idx) => {
        const checked = entry.selected.includes(idx);
        btn.classList.toggle("selected", checked);
        btn.setAttribute("aria-checked", checked ? "true" : "false");
      });
      if (otherBtn) {
        otherBtn.classList.toggle("selected", Boolean(entry.otherSelected));
        otherBtn.setAttribute("aria-checked", entry.otherSelected ? "true" : "false");
      }
      if (otherInputWrap) {
        otherInputWrap.hidden = !entry.otherSelected;
      }
      syncSubmitState();
    };

    q.options.forEach((rawOpt, optIdx) => {
      const parsed = parseOptionLabel(rawOpt);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ask-q-option${q.isMultiSelect ? " multi" : " single"}`;
      btn.setAttribute("role", q.isMultiSelect ? "checkbox" : "radio");
      btn.disabled = !interactive;
      btn.innerHTML =
        `<span class="ask-q-indicator" aria-hidden="true"></span>` +
        `<span class="ask-q-opt-index">${optIdx + 1}</span>` +
        `<span class="ask-q-opt-label">${escapeHtml(parsed.label)}</span>` +
        (parsed.recommended ? '<span class="ask-q-rec-badge">推荐</span>' : "");

      btn.addEventListener("click", () => {
        if (!interactive) return;
        if (q.isMultiSelect) {
          const pos = entry.selected.indexOf(optIdx);
          if (pos >= 0) entry.selected.splice(pos, 1);
          else entry.selected.push(optIdx);
        } else {
          entry.selected = [optIdx];
          entry.otherSelected = false;
        }
        syncQuestionDom();
      });
      optionButtons.push(btn);
      optsEl.appendChild(btn);
    });

    // Always append an "Other" custom input option (matching native ask_question UI).
    otherBtn = document.createElement("button");
    otherBtn.type = "button";
    otherBtn.className = `ask-q-option ask-q-option-other${q.isMultiSelect ? " multi" : " single"}`;
    otherBtn.setAttribute("role", q.isMultiSelect ? "checkbox" : "radio");
    otherBtn.disabled = !interactive;
    otherBtn.innerHTML =
      `<span class="ask-q-indicator" aria-hidden="true"></span>` +
      `<span class="ask-q-opt-index">${q.options.length + 1}</span>` +
      '<span class="ask-q-opt-label">其他（自定义回答）</span>';

    otherBtn.addEventListener("click", () => {
      if (!interactive) return;
      if (q.isMultiSelect) {
        entry.otherSelected = !entry.otherSelected;
      } else {
        entry.selected = [];
        entry.otherSelected = true;
      }
      syncQuestionDom();
      if (entry.otherSelected && otherInput) {
        otherInput.focus();
      }
    });
    optsEl.appendChild(otherBtn);

    otherInputWrap = document.createElement("div");
    otherInputWrap.className = "ask-q-other-wrap";
    otherInputWrap.hidden = !entry.otherSelected;
    otherInput = document.createElement("input");
    otherInput.type = "text";
    otherInput.className = "ask-q-other-input";
    otherInput.placeholder = "输入你的自定义回答…";
    otherInput.value = entry.otherText || "";
    otherInput.disabled = !interactive;
    otherInput.addEventListener("input", () => {
      entry.otherText = otherInput.value;
      syncSubmitState();
    });
    otherInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        triggerSubmit();
      }
    });
    otherInputWrap.appendChild(otherInput);
    optsEl.appendChild(otherInputWrap);

    block.appendChild(optsEl);
    listEl.appendChild(block);
    syncQuestionDom();
  });

  card.appendChild(listEl);
  footer.appendChild(hint);
  footer.appendChild(submitBtn);
  card.appendChild(footer);
  wrap.appendChild(card);
  syncSubmitState();
}

function applySessionSnapshot(snapshot) {
  if (!snapshot) {
    state.snapshot = null;
    state.msgWindow = {
      sessionId: null,
      totalMessages: 0,
      startIndex: 0,
      hasMore: false,
      loadingOlder: false,
      bufferedOlder: [],
    };
    return;
  }

  const rawMsgs = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const backendPaginated = typeof snapshot.hasMore === "boolean" && Number.isInteger(snapshot.startIndex);

  if (backendPaginated) {
    state.snapshot = { ...snapshot, messages: [...rawMsgs] };
    state.msgWindow = {
      sessionId: snapshot.sessionId,
      totalMessages: Number.isInteger(snapshot.totalMessages) ? snapshot.totalMessages : rawMsgs.length,
      startIndex: snapshot.startIndex,
      hasMore: snapshot.hasMore,
      loadingOlder: false,
      bufferedOlder: [],
    };
    return;
  }

  // Fallback for an un-restarted server returning full history: keep a local
  // window of the latest MESSAGE_PAGE_SIZE messages and reveal older ones on demand.
  if (rawMsgs.length > MESSAGE_PAGE_SIZE) {
    const splitAt = rawMsgs.length - MESSAGE_PAGE_SIZE;
    state.snapshot = { ...snapshot, messages: rawMsgs.slice(splitAt) };
    state.msgWindow = {
      sessionId: snapshot.sessionId,
      totalMessages: rawMsgs.length,
      startIndex: splitAt,
      hasMore: true,
      loadingOlder: false,
      bufferedOlder: rawMsgs.slice(0, splitAt),
    };
  } else {
    state.snapshot = { ...snapshot, messages: [...rawMsgs] };
    state.msgWindow = {
      sessionId: snapshot.sessionId,
      totalMessages: rawMsgs.length,
      startIndex: 0,
      hasMore: false,
      loadingOlder: false,
      bufferedOlder: [],
    };
  }
}

function renderHistoryLoader() {
  let bar = document.getElementById("history-loader");
  const win = state.msgWindow;
  if (!win.hasMore || !state.snapshot?.messages?.length) {
    if (bar) bar.remove();
    return null;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "history-loader";
    bar.className = "history-loader";
    el.messages.prepend(bar);
  }
  const remaining = Math.max(1, win.startIndex);
  if (win.loadingOlder) {
    bar.innerHTML =
      '<div class="history-loader-status"><span class="spinner"></span><span>正在加载更早消息…</span></div>';
  } else {
    bar.innerHTML =
      `<button type="button" class="history-loader-btn">↑ 加载更早消息（还有 ${remaining} 条）</button>`;
    bar.querySelector(".history-loader-btn")?.addEventListener("click", () => {
      loadOlderMessages();
    });
  }
  return bar;
}

async function loadOlderMessages() {
  const win = state.msgWindow;
  const sessionId = state.currentSessionId;
  if (!sessionId || !state.snapshot || !win.hasMore || win.loadingOlder) return;
  if (win.sessionId !== sessionId) return;

  win.loadingOlder = true;
  renderHistoryLoader();

  try {
    let olderMsgs = [];
    let nextStartIndex = 0;
    let nextHasMore = false;

    if (win.bufferedOlder.length > 0) {
      const takeStart = Math.max(0, win.bufferedOlder.length - MESSAGE_PAGE_SIZE);
      olderMsgs = win.bufferedOlder.slice(takeStart);
      win.bufferedOlder = win.bufferedOlder.slice(0, takeStart);
      nextStartIndex = win.bufferedOlder.length;
      nextHasMore = nextStartIndex > 0;
    } else {
      const qs = new URLSearchParams({
        before: String(win.startIndex),
        limit: String(MESSAGE_PAGE_SIZE),
      });
      const page = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?${qs.toString()}`);
      if (state.currentSessionId !== sessionId || state.msgWindow.sessionId !== sessionId) return;
      olderMsgs = Array.isArray(page.messages) ? page.messages : [];
      nextStartIndex = Number.isInteger(page.startIndex) ? page.startIndex : 0;
      nextHasMore = Boolean(page.hasMore) && olderMsgs.length > 0;
      if (Number.isInteger(page.totalMessages)) {
        win.totalMessages = Math.max(win.totalMessages, page.totalMessages);
      }
    }

    const existingIds = new Set((state.snapshot.messages || []).map((m) => m.id));
    const uniqueOlder = olderMsgs.filter((m) => m && m.id && !existingIds.has(m.id));

    win.startIndex = nextStartIndex;
    win.hasMore = nextHasMore;
    win.loadingOlder = false;

    if (!uniqueOlder.length) {
      renderHistoryLoader();
      return;
    }

    // Preserve exact reading anchor while prepending older nodes.
    suppressAutoLoadOlder = true;
    const prevScrollHeight = el.viewport.scrollHeight;
    const prevScrollTop = el.viewport.scrollTop;

    state.snapshot.messages = [...uniqueOlder, ...state.snapshot.messages];

    const frag = document.createDocumentFragment();
    const insertedNodes = [];
    suppressImageObserve = true;
    try {
      for (const item of uniqueOlder) {
        const node = buildItemElement(item);
        insertedNodes.push(node);
        frag.appendChild(node);
      }
    } finally {
      suppressImageObserve = false;
    }

    const loaderEl = renderHistoryLoader();
    if (loaderEl) {
      loaderEl.after(frag);
    } else {
      el.messages.prepend(frag);
    }

    const heightDelta = el.viewport.scrollHeight - prevScrollHeight;
    el.viewport.scrollTop = Math.max(0, prevScrollTop + heightDelta);

    for (const node of insertedNodes) {
      imageLoader.observeContainer(node);
    }
    requestAnimationFrame(() => {
      suppressAutoLoadOlder = false;
    });
  } catch (err) {
    win.loadingOlder = false;
    renderHistoryLoader();
    showToast(`加载历史消息失败：${err.message}`);
  }
}

function renderAllMessages() {
  const msgs = state.snapshot?.messages || [];
  suppressAutoLoadOlder = true;
  imageLoader.reset();
  el.messages.innerHTML = "";
  if (!msgs.length) {
    el.messages.innerHTML =
      '<div class="empty-state"><h2>局域网直连已就绪</h2>' +
      "<p>发条消息开始聊，或者点左上角切回你电脑终端里聊一半的会话。</p></div>";
    suppressAutoLoadOlder = false;
    return;
  }

  const frag = document.createDocumentFragment();
  suppressImageObserve = true;
  try {
    for (const item of msgs) {
      frag.appendChild(buildItemElement(item));
    }
  } finally {
    suppressImageObserve = false;
  }

  renderHistoryLoader();
  el.messages.appendChild(frag);
  if (state.snapshot?.running) {
    setLiveStatus("正在生成回复…");
  }

  // Jump straight to the bottom synchronously BEFORE observing lazy images,
  // so only images near the bottom viewport are requested on session open.
  state.autoScroll = true;
  el.viewport.scrollTop = el.viewport.scrollHeight;
  el.scrollBottomBtn.hidden = true;
  imageLoader.observeContainer(el.messages);

  requestAnimationFrame(() => {
    el.viewport.scrollTop = el.viewport.scrollHeight;
    el.scrollBottomBtn.hidden = true;
    suppressAutoLoadOlder = false;
  });
}

function upsertMessageItem(item) {
  if (!item || !item.id || !state.snapshot) return;
  const empty = el.messages.querySelector(".empty-state");
  if (empty) empty.remove();

  const list = state.snapshot.messages;
  const idx = list.findIndex((m) => m.id === item.id);
  if (idx >= 0) {
    list[idx] = item;
  } else {
    list.push(item);
    state.msgWindow.totalMessages = Math.max(state.msgWindow.totalMessages + 1, list.length);
  }

  let node = el.messages.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
  if (node) {
    updateItemElement(node, item);
  } else {
    node = buildItemElement(item);
    const liveRow = document.getElementById("live-status-row");
    if (liveRow) el.messages.insertBefore(node, liveRow);
    else el.messages.appendChild(node);
  }
  if (item.type === "user" || item.type === "divider" || (item.type === "tool" && extractAskQuestionPayloadFromItem(item))) {
    refreshAskQuestionCards();
  }
  if (state.autoScroll) scrollToBottom(false);
}

function renderPermissions() {
  const perms = state.snapshot?.pendingPermissions || [];
  el.permissionsDock.innerHTML = "";
  if (!perms.length) {
    el.permissionsDock.hidden = true;
    return;
  }
  el.permissionsDock.hidden = false;

  for (const perm of perms) {
    const card = document.createElement("div");
    card.className = "perm-card";

    const title = document.createElement("div");
    title.className = "perm-title";
    title.textContent = `需要确认：${perm.toolCall?.title || perm.toolCall?.name || "工具权限"}`;
    card.appendChild(title);

    const rawDetail = perm.toolCall?.rawInput ?? perm.toolCall?.args ?? perm.toolCall;
    if (rawDetail) {
      const detail = document.createElement("pre");
      detail.className = "perm-detail";
      if (typeof rawDetail === "string") {
        detail.textContent = rawDetail;
      } else if (typeof rawDetail?.CommandLine === "string") {
        detail.textContent = `$ ${rawDetail.CommandLine}`;
      } else if (typeof rawDetail?.cmd === "string") {
        detail.textContent = `$ ${rawDetail.cmd}`;
      } else if (typeof rawDetail?.Path === "string") {
        detail.textContent = shortenPath(rawDetail.Path);
      } else {
        detail.textContent = JSON.stringify(rawDetail, null, 2);
      }
      card.appendChild(detail);
    }

    const actions = document.createElement("div");
    actions.className = "perm-actions";
    const options = Array.isArray(perm.options) && perm.options.length
      ? perm.options
      : [{ optionId: "allow_once", name: "允许", kind: "allow_once" }];

    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isReject = String(opt.kind || "").startsWith("reject");
      btn.className = `perm-btn ${isReject ? "reject" : "allow"}`;
      btn.textContent = opt.name || opt.optionId;
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api(`/api/permissions/${encodeURIComponent(perm.requestId)}`, {
            method: "POST",
            body: JSON.stringify({ optionId: opt.optionId }),
          });
        } catch (err) {
          showToast(`审批失败：${err.message}`);
          btn.disabled = false;
        }
      });
      actions.appendChild(btn);
    }
    card.appendChild(actions);
    el.permissionsDock.appendChild(card);
  }
}

// Scroll tracking
function isNearBottom() {
  const { scrollTop, scrollHeight, clientHeight } = el.viewport;
  return scrollHeight - scrollTop - clientHeight < 90;
}

function scrollToBottom(force = false) {
  if (!force && !state.autoScroll) return;
  requestAnimationFrame(() => {
    el.viewport.scrollTop = el.viewport.scrollHeight;
    el.scrollBottomBtn.hidden = true;
  });
}

// Sessions actions
async function refreshSessions() {
  const data = await api("/api/sessions");
  state.sessions = data.sessions || [];
  if (data.cwd) {
    state.defaultCwd = data.cwd;
    el.workspacePathText.textContent = data.cwd;
    el.workspacePath.title = `浏览本地文件：${data.cwd}`;
  }
  if (data.agentInfo) {
    el.agentVersion.textContent = `${data.agentInfo.name || "ACP"} v${data.agentInfo.version || ""}`;
  }
  renderSessionList();
}

async function selectSession(sessionId, { reload = false } = {}) {
  state.currentSessionId = sessionId;
  loadDismissedDocksForSession(sessionId);
  state.activity = null;
  closeActivityDetail();
  renderActivityDock();
  localStorage.setItem("agy_web_last_session", sessionId);
  history.replaceState(null, "", `#session=${encodeURIComponent(sessionId)}`);
  renderSessionList();
  subscribeWs(sessionId, { silent: true });

  try {
    const qs = new URLSearchParams({ limit: String(MESSAGE_PAGE_SIZE) });
    if (reload) qs.set("reload", "1");
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}?${qs.toString()}`);
    if (state.currentSessionId !== sessionId) return;
    applySessionSnapshot(data.snapshot);
    state.activity = data.activity || null;
    renderHeaderMeta();
    renderPlan();
    renderActivityDock();
    renderAllMessages();
    renderPermissions();
  } catch (err) {
    if (state.currentSessionId !== sessionId) return;
    showToast(`加载会话失败：${err.message}`);
  }
}

async function createNewSession() {
  try {
    const data = await api("/api/sessions", { method: "POST", body: JSON.stringify({}) });
    applySessionSnapshot(data.snapshot);
    state.activity = null;
    closeActivityDetail();
    state.currentSessionId = data.snapshot.sessionId;
    loadDismissedDocksForSession(state.currentSessionId);
    localStorage.setItem("agy_web_last_session", state.currentSessionId);
    history.replaceState(null, "", `#session=${encodeURIComponent(state.currentSessionId)}`);
    subscribeWs(state.currentSessionId, { silent: true });
    renderHeaderMeta();
    renderPlan();
    renderActivityDock();
    renderAllMessages();
    renderPermissions();
    closeDrawer();
    await refreshSessions();
    el.promptInput.focus();
  } catch (err) {
    showToast(`新建会话失败：${err.message}`);
  }
}

async function deleteSessionItem(session) {
  if (!session?.sessionId) return;
  if (session.running) {
    showToast("该会话正在生成回复，请先停止后再删除");
    return;
  }
  const preview = [session.title || "未命名对话", formatTime(session.updatedAt)].filter(Boolean).join(" · ");
  const ok = await askConfirm({
    title: "删除这个会话？",
    description: "将永久删除该会话及其本地记录，无法恢复。",
    preview,
    confirmText: "确认删除",
    danger: true,
  });
  if (!ok) return;

  try {
    state.deletingSessionId = session.sessionId;
    await api(`/api/sessions/${encodeURIComponent(session.sessionId)}`, { method: "DELETE" });
    clearDismissedDocksForSession(session.sessionId);
    const wasCurrent = state.currentSessionId === session.sessionId;
    await refreshSessions();
    if (wasCurrent) {
      const next = state.sessions[0]?.sessionId;
      if (next) {
        await selectSession(next);
      } else {
        await createNewSession();
      }
    }
    showToast("已删除会话");
  } catch (err) {
    showToast(`删除失败：${err.message}`);
  } finally {
    state.deletingSessionId = null;
  }
}

async function forkCurrentSession() {
  if (!state.currentSessionId) return;
  const ok = await askConfirm({
    title: "分叉当前会话？",
    description: "将从当前最新进度复制出一个独立分支会话（会话数 +1），原会话保留不变。",
    confirmText: "确认分叉",
  });
  if (!ok) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/fork`, {
      method: "POST",
    });
    applySessionSnapshot(data.snapshot);
    state.activity = null;
    closeActivityDetail();
    state.currentSessionId = data.snapshot.sessionId;
    loadDismissedDocksForSession(state.currentSessionId);
    localStorage.setItem("agy_web_last_session", state.currentSessionId);
    history.replaceState(null, "", `#session=${encodeURIComponent(state.currentSessionId)}`);
    subscribeWs(state.currentSessionId, { silent: true });
    renderHeaderMeta();
    renderPlan();
    renderActivityDock();
    renderAllMessages();
    renderPermissions();
    await refreshSessions();
    showToast("已分叉出新会话");
  } catch (err) {
    showToast(`分叉失败：${err.message}`);
  }
}

async function rewindToMessage(messageId) {
  if (!state.currentSessionId || !messageId) return;
  const msgs = state.snapshot?.messages || [];
  const target = msgs.find((m) => m.id === messageId && m.type === "user");
  const preview = target
    ? [target.images?.length ? `[附带 ${target.images.length} 张图片]` : "", target.text || ""].filter(Boolean).join("\n")
    : "";
  const ok = await askConfirm({
    title: "回溯到这条消息？",
    description: "将保留这条消息之前的干净对话上下文并新建一个会话（会话数 +1），把这条消息填回输入框方便修改重发。磁盘文件不会自动回滚。",
    preview,
    confirmText: "确认回溯",
  });
  if (!ok) return;

  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/rewind`, {
      method: "POST",
      body: JSON.stringify({ messageId }),
    });
    applySessionSnapshot(data.snapshot);
    state.activity = null;
    closeActivityDetail();
    state.currentSessionId = data.snapshot.sessionId;
    loadDismissedDocksForSession(state.currentSessionId);
    localStorage.setItem("agy_web_last_session", state.currentSessionId);
    history.replaceState(null, "", `#session=${encodeURIComponent(state.currentSessionId)}`);
    subscribeWs(state.currentSessionId, { silent: true });
    renderHeaderMeta();
    renderPlan();
    renderActivityDock();
    renderAllMessages();
    renderPermissions();

    // Restore the rewound message into the composer so the user can tweak and resend.
    el.promptInput.value = data.draft?.text || "";
    autoResizeInput();
    state.attachments = Array.isArray(data.draft?.images) ? data.draft.images : [];
    state.fileAttachments = [];
    renderAttachments();

    await refreshSessions();
    showToast("已回溯到干净上下文");
    el.promptInput.focus();
  } catch (err) {
    showToast(`回溯失败：${err.message}`);
  }
}

const isTouchDevice = () => window.matchMedia?.("(pointer: coarse)")?.matches;

// Mobile virtual-keyboard & dynamic-toolbar viewport synchronization.
let viewportSyncTimers = [];
let lastViewportHeight = 0;
let lastViewportOffsetTop = -1;
let baselineViewportHeight = 0;
let lastOrientationKey = "";

function getOrientationKey() {
  return window.innerWidth > window.innerHeight ? "landscape" : "portrait";
}

function syncVisualViewport({ keepBottom = true } = {}) {
  const vv = window.visualViewport;
  if (vv && typeof vv.scale === "number" && Math.abs(vv.scale - 1) > 0.05) {
    return;
  }

  const height = Math.floor(vv ? vv.height : window.innerHeight);
  const offsetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
  if (!height || height < 120) return;

  const orientKey = getOrientationKey();
  if (orientKey !== lastOrientationKey) {
    lastOrientationKey = orientKey;
    baselineViewportHeight = height;
  } else if (height > baselineViewportHeight) {
    baselineViewportHeight = height;
  }

  const wasNearBottom = keepBottom && (state.autoScroll || isNearBottom());
  const heightChanged = height !== lastViewportHeight;
  const offsetChanged = offsetTop !== lastViewportOffsetTop;
  const root = document.documentElement;

  if (heightChanged) {
    root.style.setProperty("--app-height", `${height}px`);
    lastViewportHeight = height;
  }
  if (offsetChanged) {
    root.style.setProperty("--app-offset-top", `${offsetTop}px`);
    lastViewportOffsetTop = offsetTop;
  }

  const keyboardOpen =
    isTouchDevice() &&
    document.activeElement === el.promptInput &&
    baselineViewportHeight - height > 120;
  root.classList.toggle("keyboard-open", Boolean(keyboardOpen));

  if (window.scrollY !== 0 || document.documentElement.scrollTop !== 0) {
    window.scrollTo(0, 0);
  }

  if (heightChanged) {
    autoResizeInput();
    if (wasNearBottom) {
      state.autoScroll = true;
      el.viewport.scrollTop = el.viewport.scrollHeight;
      el.scrollBottomBtn.hidden = true;
      scrollToBottom(true);
    }
  }
}

function scheduleViewportSync() {
  for (const id of viewportSyncTimers) clearTimeout(id);
  viewportSyncTimers = [];
  syncVisualViewport();
  for (const delay of [80, 220, 420]) {
    viewportSyncTimers.push(setTimeout(() => syncVisualViewport(), delay));
  }
}

function initViewportSync() {
  syncVisualViewport({ keepBottom: false });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", () => syncVisualViewport());
    window.visualViewport.addEventListener("scroll", () => syncVisualViewport());
  }
  window.addEventListener("resize", () => syncVisualViewport());
  window.addEventListener("orientationchange", scheduleViewportSync);
  el.promptInput.addEventListener("focus", scheduleViewportSync);
  el.promptInput.addEventListener("blur", scheduleViewportSync);
}

// Composer & attachments
function autoResizeInput() {
  const prevHeight = el.promptInput.offsetHeight;
  el.promptInput.style.height = "auto";
  const maxHeight =
    document.documentElement.classList.contains("keyboard-open") && lastViewportHeight
      ? Math.min(150, Math.max(96, Math.round(lastViewportHeight * 0.34)))
      : 150;
  el.promptInput.style.height = `${Math.min(el.promptInput.scrollHeight, maxHeight)}px`;
  if (el.promptInput.offsetHeight !== prevHeight && state.autoScroll) {
    scrollToBottom(false);
  }
}

function formatBytesKb(base64Len) {
  const bytes = Math.round((base64Len * 3) / 4);
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderAttachments() {
  el.attachmentStrip.innerHTML = "";
  if (!state.attachments.length && !state.fileAttachments.length) {
    el.attachmentStrip.hidden = true;
    updateComposerDisabled();
    return;
  }
  el.attachmentStrip.hidden = false;
  state.attachments.forEach((att, index) => {
    const box = document.createElement("div");
    box.className = "attachment-thumb";
    if (att.pending) {
      box.innerHTML = '<div class="attachment-pending"><span class="spinner"></span><span>处理中</span></div>';
    } else {
      const img = document.createElement("img");
      img.src = `data:${att.mimeType};base64,${att.data}`;
      img.alt = att.name || "image";
      box.appendChild(img);
      const size = document.createElement("span");
      size.className = "attachment-size";
      if (att.modelImage?.sampledCount) {
        size.textContent = `GIF·${att.modelImage.sampledCount}帧`;
        box.title = `动图 ${formatBytesKb(att.data.length)}（已提取 ${att.modelImage.sampledCount}/${att.modelImage.frameCount} 帧供模型查看）`;
      } else {
        size.textContent = formatBytesKb(att.data.length);
      }
      box.appendChild(size);
    }
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attachment-remove";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    });
    box.appendChild(rm);
    el.attachmentStrip.appendChild(box);
  });

  state.fileAttachments.forEach((att, index) => {
    const box = document.createElement("div");
    box.className = "attachment-file";
    box.title = `${att.name}（将原样上传至工作区 .uploads/）`;
    box.innerHTML =
      '<span class="attachment-file-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg></span>' +
      '<div class="attachment-file-meta">' +
      `<span class="attachment-file-name">${escapeHtml(att.name)}</span>` +
      `<span class="attachment-file-sub">${escapeHtml(formatFileBytes(att.size))} · .uploads/</span>` +
      "</div>";
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attachment-remove";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      state.fileAttachments.splice(index, 1);
      renderAttachments();
    });
    box.appendChild(rm);
    el.attachmentStrip.appendChild(box);
  });

  updateComposerDisabled();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function prepareImageFile(file) {
  const COMPRESS_THRESHOLD = 450 * 1024;
  const rawDataUrl = await readFileAsDataUrl(file);
  const rawBase64 = rawDataUrl.split(",")[1] || "";

  let rawBytes = null;
  try {
    rawBytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    rawBytes = rawBase64 ? base64ToUint8Array(rawBase64) : null;
  }

  const sniffedMime = rawBytes ? detectImageMimeFromBytes(rawBytes) : "";
  const effectiveMime = sniffedMime || (file.type?.startsWith("image/") ? file.type : "image/png");

  if (effectiveMime === "image/gif") {
    let modelImage = null;
    try {
      if (rawBytes) {
        modelImage = await buildGifStoryboardInBrowser(rawBytes);
      }
    } catch {
      modelImage = null;
    }
    return {
      name: file.name,
      mimeType: "image/gif",
      data: rawBase64,
      ...(modelImage ? { modelImage } : {}),
    };
  }

  if (file.size <= COMPRESS_THRESHOLD) {
    return { name: file.name, mimeType: effectiveMime, data: rawBase64 };
  }

  try {
    const img = await new Promise((resolve, reject) => {
      const elImg = new Image();
      elImg.onload = () => resolve(elImg);
      elImg.onerror = () => reject(new Error("decode failed"));
      elImg.src = rawDataUrl;
    });
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    const { width: w, height: h, isLongImage } = computeImageResizeDimensions(natW, natH);

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h);

    const compressedUrl = canvas.toDataURL("image/jpeg", isLongImage ? 0.9 : 0.86);
    const compressedBase64 = compressedUrl.split(",")[1] || "";
    if (compressedBase64 && compressedBase64.length < rawBase64.length) {
      return { name: file.name, mimeType: "image/jpeg", data: compressedBase64 };
    }
  } catch {
    // Fallback to original bytes if canvas compression is unavailable.
  }

  return { name: file.name, mimeType: effectiveMime, data: rawBase64 };
}

function addWorkspaceFiles(fileList) {
  const MAX_FILES = 20;
  const MAX_BYTES = 100 * 1024 * 1024;
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;

  for (const file of files) {
    if (state.fileAttachments.length >= MAX_FILES) {
      showToast(`单次最多附加 ${MAX_FILES} 个文件`);
      break;
    }
    if (file.size > MAX_BYTES) {
      showToast(`文件 ${file.name} 超过 100MB，已跳过`);
      continue;
    }
    state.fileAttachments.push({
      file,
      name: file.name || "upload",
      size: Number(file.size) || 0,
    });
  }
  renderAttachments();
}

async function addImageFiles(fileList) {
  const files = Array.from(fileList || []).filter(
    (f) => f.type.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(f.name || ""),
  );
  if (!files.length) return;

  for (const file of files) {
    if (file.size > 20 * 1024 * 1024) {
      showToast(`图片 ${file.name} 超过 20MB，已跳过`);
      continue;
    }
    const placeholder = { pending: true, name: file.name };
    state.attachments.push(placeholder);
    renderAttachments();

    try {
      const prepared = await prepareImageFile(file);
      const idx = state.attachments.indexOf(placeholder);
      if (idx >= 0) {
        if (prepared.data) state.attachments[idx] = prepared;
        else state.attachments.splice(idx, 1);
      }
    } catch {
      const idx = state.attachments.indexOf(placeholder);
      if (idx >= 0) state.attachments.splice(idx, 1);
      showToast(`读取图片 ${file.name} 失败`);
    }
    renderAttachments();
  }
}

function updateSlashMenu() {
  const val = el.promptInput.value;
  if (!val.startsWith("/") || /\s/.test(val)) {
    el.slashMenu.hidden = true;
    return;
  }
  const cmds = state.snapshot?.availableCommands || [];
  const q = val.slice(1).toLowerCase();
  const matched = cmds.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 10);
  if (!matched.length) {
    el.slashMenu.hidden = true;
    return;
  }
  el.slashMenu.innerHTML = "";
  for (const cmd of matched) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slash-item";
    btn.innerHTML =
      `<span class="slash-name">/${escapeHtml(cmd.name)}</span>` +
      `<span class="slash-desc">${escapeHtml(cmd.description || "")}</span>`;
    btn.addEventListener("click", () => {
      el.promptInput.value = `/${cmd.name} `;
      el.slashMenu.hidden = true;
      autoResizeInput();
      el.promptInput.focus();
    });
    el.slashMenu.appendChild(btn);
  }
  el.slashMenu.hidden = false;
}

function postJsonWithProgress(url, payload, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.upload.addEventListener("progress", (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    });
    xhr.addEventListener("load", () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `HTTP ${xhr.status}`));
      }
    });
    xhr.addEventListener("error", () => reject(new Error("网络错误，上传中断")));
    xhr.addEventListener("abort", () => reject(new Error("上传已取消")));
    xhr.send(JSON.stringify(payload));
  });
}

function postFormDataWithProgress(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.withCredentials = true;
    xhr.upload.addEventListener("progress", (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    });
    xhr.addEventListener("load", () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `HTTP ${xhr.status}`));
      }
    });
    xhr.addEventListener("error", () => reject(new Error("网络错误，文件上传中断")));
    xhr.addEventListener("abort", () => reject(new Error("文件上传已取消")));
    xhr.send(formData);
  });
}

function removeOptimisticBubble() {
  const opt = el.messages.querySelector('[data-optimistic="1"]');
  if (opt) opt.remove();
}

async function sendPromptPayload({ text, images = [], files = [], clearComposer = false } = {}) {
  if (state.sending) return false;
  const optimisticImages = images.map(({ data, mimeType }) => ({ data, mimeType }));
  const pendingFiles = Array.isArray(files) ? files : [];
  if (!String(text || "").trim() && !images.length && !pendingFiles.length) return false;
  if (!state.currentSessionId) {
    await createNewSession();
  }
  if (!state.currentSessionId) return false;

  const savedAttachments = clearComposer ? [...state.attachments] : [];
  const savedFiles = clearComposer ? [...state.fileAttachments] : [];
  state.sending = true;
  if (clearComposer) {
    el.promptInput.value = "";
    autoResizeInput();
    el.slashMenu.hidden = true;
    state.attachments = [];
    state.fileAttachments = [];
    renderAttachments();
  }
  refreshAskQuestionCards();
  state.autoScroll = true;

  // Show optimistic bubble immediately so mobile taps feel instant.
  const empty = el.messages.querySelector(".empty-state");
  if (empty) empty.remove();
  removeOptimisticBubble();
  const optNode = buildItemElement({
    id: "__optimistic__",
    type: "user",
    text,
    images: optimisticImages,
    pendingFiles,
    timestamp: new Date().toISOString(),
  });
  optNode.dataset.optimistic = "1";
  const bubble = optNode.querySelector(".msg-user");
  if (bubble) {
    bubble.classList.add("optimistic");
    const statusLine = document.createElement("div");
    statusLine.className = "msg-upload-status";
    const initialLabel = pendingFiles.length
      ? "正在上传文件 0%…"
      : (images.length ? "正在上传图片 0%…" : "正在发送…");
    statusLine.innerHTML = `<span class="spinner"></span><span class="upload-label">${initialLabel}</span>`;
    bubble.appendChild(statusLine);
  }
  el.messages.appendChild(optNode);
  setLiveStatus("");
  scrollToBottom(true);

  let ok = false;
  let finalText = text;
  let filesUploaded = false;
  try {
    if (pendingFiles.length > 0) {
      const formData = new FormData();
      const targetCwd = state.snapshot?.cwd || state.defaultCwd || "";
      if (targetCwd) formData.append("cwd", targetCwd);
      for (const f of pendingFiles) {
        formData.append("files", f.file, f.name);
      }
      const uploaded = await postFormDataWithProgress("/api/files/upload", formData, (pct) => {
        const label = pct < 100 ? `正在上传文件 ${pct}%…` : "文件已落盘，正在发送…";
        const labelEl = optNode.querySelector(".upload-label");
        if (labelEl) labelEl.textContent = label;
      });
      finalText = formatPromptWithUploadedFiles(text, uploaded?.files || []);
      filesUploaded = true;
    }

    const endpoint = `/api/sessions/${encodeURIComponent(state.currentSessionId)}/prompt`;
    await postJsonWithProgress(endpoint, { text: finalText, images }, (pct) => {
      if (!images.length) return;
      const label = pct < 100 ? `正在上传图片 ${pct}%…` : "上传完成，等待响应…";
      const labelEl = optNode.querySelector(".upload-label");
      if (labelEl) labelEl.textContent = label;
    });
    ok = true;
  } catch (err) {
    removeOptimisticBubble();
    setLiveStatus("");
    showToast(`发送失败：${err.message}`);
    if (clearComposer) {
      el.promptInput.value = filesUploaded ? finalText : text;
      state.attachments = savedAttachments;
      state.fileAttachments = filesUploaded ? [] : savedFiles;
      renderAttachments();
      autoResizeInput();
    }
  } finally {
    state.sending = false;
    updateComposerDisabled();
    refreshAskQuestionCards();
  }
  return ok;
}

async function sendCurrentPrompt() {
  if (state.sending || state.attachments.some((a) => a.pending)) return;
  const text = el.promptInput.value;
  const images = [];
  for (const att of state.attachments) {
    let attBytes = null;
    let effectiveMime = att.mimeType || "image/png";
    if (att.data) {
      try {
        // Sniff header bytes (first 16 bytes suffice) so mislabeled extensions never mismatch payload.
        const headBytes = base64ToUint8Array(att.data.slice(0, 24));
        const sniffed = detectImageMimeFromBytes(headBytes);
        if (sniffed) effectiveMime = sniffed;
      } catch {
        // Keep declared MIME type if header decode fails.
      }
    }
    let modelImage = effectiveMime === "image/gif" ? att.modelImage || null : null;
    if (!modelImage && effectiveMime === "image/gif" && att.data) {
      try {
        attBytes = base64ToUint8Array(att.data);
        modelImage = await buildGifStoryboardInBrowser(attBytes);
      } catch {
        modelImage = null;
      }
    }
    images.push({
      data: att.data,
      mimeType: effectiveMime,
      ...(modelImage ? { modelImage } : {}),
    });
  }
  const files = [...state.fileAttachments];
  await sendPromptPayload({ text, images, files, clearComposer: true });
}

async function cancelCurrentPrompt() {
  if (!state.currentSessionId) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/cancel`, { method: "POST" });
  } catch (err) {
    showToast(`停止失败：${err.message}`);
  }
}

// WebSocket with auto-reconnect & mobile sleep recovery
function setWsStatus(status) {
  el.wsDot.className = `status-dot ${status}`;
  el.wsDot.title = status === "connected" ? "已连接" : status === "error" ? "已断开" : "连接中";
}

function subscribeWs(sessionId, { silent = false } = {}) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN && sessionId) {
    state.ws.send(JSON.stringify({ type: "subscribe", sessionId, silent, limit: MESSAGE_PAGE_SIZE }));
  }
}

function connectWs() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const query = state.currentSessionId ? `?sessionId=${encodeURIComponent(state.currentSessionId)}` : "";
  const ws = new WebSocket(`${proto}//${location.host}/ws${query}`);
  state.ws = ws;
  setWsStatus("");

  ws.addEventListener("open", () => {
    const wasReconnect = state.reconnectAttempt > 0;
    state.wsConnected = true;
    state.reconnectAttempt = 0;
    setWsStatus("connected");
    if (state.currentSessionId) {
      subscribeWs(state.currentSessionId, { silent: true });
    }
    if (wasReconnect) {
      refreshSessions().catch(() => {});
      if (state.currentSessionId) selectSession(state.currentSessionId).catch(() => {});
    }
    if (state.pingTimer) clearInterval(state.pingTimer);
    state.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 20_000);
  });

  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleWsMessage(msg);
  });

  ws.addEventListener("close", () => {
    state.wsConnected = false;
    setWsStatus("error");
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    const delay = Math.min(5000, 800 * Math.pow(1.6, state.reconnectAttempt++));
    state.reconnectTimer = setTimeout(connectWs, delay);
  });
}

function handleWsMessage(msg) {
  if (msg.type === "pong") return;

  if (msg.type === "bridge_status") {
    if (msg.agentInfo) {
      el.agentVersion.textContent = `${msg.agentInfo.name || "ACP"} v${msg.agentInfo.version || ""}`;
    }
    if (!msg.connected && msg.error) {
      showToast(`ACP 后端断开，正在等待重连…`);
    }
    return;
  }

  if (msg.type === "sessions_changed") {
    refreshSessions().catch(() => {});
    return;
  }

  if (msg.type === "session_deleted") {
    const deletedId = msg.sessionId;
    if (deletedId) clearDismissedDocksForSession(deletedId);
    if (deletedId && deletedId === state.deletingSessionId) return;
    refreshSessions()
      .then(() => {
        if (deletedId && deletedId === state.currentSessionId) {
          const next = state.sessions[0]?.sessionId;
          if (next) selectSession(next);
          else createNewSession();
        }
      })
      .catch(() => {});
    return;
  }

  if (msg.type === "session_snapshot" && msg.snapshot?.sessionId === state.currentSessionId) {
    applySessionSnapshot(msg.snapshot);
    renderHeaderMeta();
    renderPlan();
    renderAllMessages();
    renderPermissions();
    return;
  }

  if (msg.type === "permission_request") {
    if (msg.sessionId === state.currentSessionId && state.snapshot) {
      state.snapshot.pendingPermissions = state.snapshot.pendingPermissions || [];
      if (!state.snapshot.pendingPermissions.some((p) => p.requestId === msg.permission.requestId)) {
        state.snapshot.pendingPermissions.push(msg.permission);
      }
      renderPermissions();
    } else {
      showToast("另一会话有待审批权限请求");
    }
    return;
  }

  if (msg.type === "permission_resolved") {
    if (msg.sessionId === state.currentSessionId && state.snapshot) {
      state.snapshot.pendingPermissions = (state.snapshot.pendingPermissions || []).filter(
        (p) => p.requestId !== msg.requestId,
      );
      renderPermissions();
    }
    return;
  }

  if (msg.type === "activity_update" && msg.sessionId === state.currentSessionId) {
    state.activity = msg.activity || null;
    renderActivityDock();
    refreshLinkedToolCards();
    if (state.activityDetail.open) {
      refreshActivityDetail({ silent: true }).catch(() => {});
    }
    return;
  }

  if (msg.sessionId !== state.currentSessionId || !state.snapshot) return;

  if (msg.type === "turn_start") {
    state.snapshot.running = true;
    const optNode = el.messages.querySelector('[data-optimistic="1"]');
    if (optNode && msg.userItem?.id) {
      // Promote optimistic bubble in-place so already-decoded <img> elements never flash.
      delete optNode.dataset.optimistic;
      optNode.dataset.itemId = msg.userItem.id;
      const bubble = optNode.querySelector(".msg-user");
      if (bubble) {
        bubble.classList.remove("optimistic");
        bubble.querySelector(".msg-upload-status")?.remove();
        // Attach server media URLs for Lightbox/download without replacing decoded <img> src.
        const domImgs = bubble.querySelectorAll(".msg-images img");
        const srvImgs = Array.isArray(msg.userItem.images) ? msg.userItem.images : [];
        domImgs.forEach((imgEl, i) => {
          const srvUrl = srvImgs[i]?.url;
          if (srvUrl) imgEl.dataset.fullUrl = srvUrl;
        });
        // Upgrade any pending workspace-file chips with their persisted server paths.
        const srvFiles = renderUserMessageParts(msg.userItem.text || "").files;
        if (srvFiles.length > 0 && bubble.querySelector(".msg-file-chip.is-pending")) {
          const oldStrip = bubble.querySelector(".msg-files");
          const newStrip = document.createElement("div");
          newStrip.className = "msg-files";
          for (const f of srvFiles) {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "msg-file-chip";
            chip.dataset.filePath = f.path;
            chip.title = `点击查看工作区文件：${f.path}`;
            chip.innerHTML =
              '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>' +
              `<span class="msg-file-chip-name">${escapeHtml(f.name)}</span>` +
              (f.sizeLabel ? `<span class="msg-file-chip-meta">${escapeHtml(f.sizeLabel)}</span>` : "");
            newStrip.appendChild(chip);
          }
          if (oldStrip) oldStrip.replaceWith(newStrip);
          else bubble.prepend(newStrip);
        }
      }
      syncUserMeta(optNode, msg.userItem);
      const list = state.snapshot.messages;
      if (!list.some((m) => m.id === msg.userItem.id)) {
        list.push(msg.userItem);
        state.msgWindow.totalMessages = Math.max(state.msgWindow.totalMessages + 1, list.length);
      }
    } else {
      removeOptimisticBubble();
      if (msg.userItem) upsertMessageItem(msg.userItem);
    }
    const hasImgs = Array.isArray(msg.userItem?.images) && msg.userItem.images.length > 0;
    setLiveStatus(hasImgs ? "图片已送达，等待模型读取并思考…" : "等待模型响应…");
    refreshAskQuestionCards();
    renderHeaderMeta();
    return;
  }

  if (msg.type === "turn_error" && msg.error) {
    removeOptimisticBubble();
    setLiveStatus("");
    upsertMessageItem(msg.error);
    return;
  }

  if (msg.type === "turn_end") {
    removeOptimisticBubble();
    setLiveStatus("");
    state.snapshot.running = false;
    for (const item of state.snapshot.messages) {
      if (item.streaming) {
        item.streaming = false;
        const node = el.messages.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
        if (node) updateItemElement(node, item);
      } else if (
        item.type === "tool" &&
        ["in_progress", "running", "pending"].includes(String(item.status || "").toLowerCase())
      ) {
        const node = el.messages.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
        if (node) updateItemElement(node, item);
      }
    }
    renderHeaderMeta();
    refreshAskQuestionCards();
    fetchQuota({ force: false, silent: true });
    return;
  }

  if (msg.type === "session_update") {
    const delta = msg.snapshotDelta || {};
    const kind = msg.update?.sessionUpdate;
    if (delta.item) {
      upsertMessageItem(delta.item);
      if (
        kind === "agent_thought_chunk" ||
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "agent_message_chunk"
      ) {
        // The thought card, tool card, or streaming message already displays live progress.
        setLiveStatus("");
      }
    }
    if (delta.configOptions) {
      state.snapshot.configOptions = delta.configOptions;
      renderHeaderMeta();
    }
    if (delta.usage) {
      state.snapshot.usage = delta.usage;
      renderHeaderMeta();
    }
    if (typeof delta.title === "string") {
      state.snapshot.title = delta.title;
      renderHeaderMeta();
    }
    if (Array.isArray(delta.availableCommands)) {
      state.snapshot.availableCommands = delta.availableCommands;
    }
    if (Array.isArray(delta.plan)) {
      state.snapshot.plan = delta.plan;
      renderPlan();
    }
  }
}

// Event wiring
el.openDrawerBtn.addEventListener("click", openDrawer);
el.closeDrawerBtn.addEventListener("click", closeDrawer);
el.drawerBackdrop.addEventListener("click", closeDrawer);
el.themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  applyTheme(next);
});
el.newChatBtn.addEventListener("click", createNewSession);
el.filesBtn.addEventListener("click", () => openFileBrowser());
el.workspacePath.addEventListener("click", () => {
  closeDrawer();
  openFileBrowser({ dirPath: state.snapshot?.cwd || state.defaultCwd || "" });
});
el.forkBtn.addEventListener("click", forkCurrentSession);
el.reloadBtn.addEventListener("click", () => {
  if (state.currentSessionId) {
    selectSession(state.currentSessionId, { reload: true });
    showToast("已重新同步会话");
  }
});
el.configPill.addEventListener("click", openConfigSheet);
el.closeSheetBtn.addEventListener("click", closeConfigSheet);
el.configSheetBackdrop.addEventListener("click", closeConfigSheet);
el.quotaBtn.addEventListener("click", openQuotaSheet);
el.sidebarQuotaBtn.addEventListener("click", () => {
  closeDrawer();
  openQuotaSheet();
});
el.closeQuotaBtn.addEventListener("click", closeQuotaSheet);
el.quotaSheetBackdrop.addEventListener("click", closeQuotaSheet);
el.refreshQuotaBtn.addEventListener("click", () => fetchQuota({ force: true, silent: false }));
el.closeActivityBtn.addEventListener("click", closeActivityDetail);
el.activitySheetBackdrop.addEventListener("click", closeActivityDetail);
el.refreshActivityBtn.addEventListener("click", () => refreshActivityDetail({ silent: false }));
el.activitySheetBody.addEventListener("click", async (ev) => {
  const copyBtn = ev.target.closest(".copy-code-btn");
  if (!copyBtn) return;
  try {
    await copyTextToClipboard(resolveCopyButtonText(copyBtn));
    flashCopyButton(copyBtn);
  } catch {
    showToast("复制失败，请手动选中");
  }
});

// File browser & viewer wiring
el.closeFileModalBtn.addEventListener("click", closeFileModal);
el.fileModalBackdrop.addEventListener("click", closeFileModal);
el.fileBackBtn.addEventListener("click", () => {
  const fb = state.fileBrowser;
  fb.mobileView = "dir";
  updateFileModalViewClass();
  renderFileBreadcrumbs();
  if (!fb.dirData) {
    loadFileDirectory(fb.fileData?.parentPath || state.snapshot?.cwd || state.defaultCwd || "");
  }
});
el.fileRefreshBtn.addEventListener("click", () => {
  const fb = state.fileBrowser;
  if (fb.dirPath || fb.dirData) {
    loadFileDirectory(fb.dirPath || fb.dirData?.path || "");
  }
  if (fb.filePath && fb.fileData) {
    openLocalFile(fb.filePath, { lineStart: fb.lineStart, lineEnd: fb.lineEnd, syncDir: false });
  }
});
el.fileFilterInput.addEventListener("input", () => {
  state.fileBrowser.filter = el.fileFilterInput.value;
  renderFileDirectory();
});
el.fileHiddenToggle.addEventListener("click", () => {
  const fb = state.fileBrowser;
  fb.showHidden = !fb.showHidden;
  loadFileDirectory(fb.dirPath || fb.dirData?.path || "");
});
el.fileModePreviewBtn.addEventListener("click", () => {
  state.fileBrowser.viewMode = "preview";
  renderFileViewer();
});
el.fileModeSourceBtn.addEventListener("click", () => {
  state.fileBrowser.viewMode = "source";
  renderFileViewer();
});
el.fileWrapBtn.addEventListener("click", () => {
  const fb = state.fileBrowser;
  fb.wrapLines = !fb.wrapLines;
  localStorage.setItem("agy_web_file_wrap", fb.wrapLines ? "1" : "0");
  renderFileViewer();
});
el.fileLineJumpBtn.addEventListener("click", scrollToHighlightedLine);
el.fileCopyPathBtn.addEventListener("click", async () => {
  const data = state.fileBrowser.fileData;
  if (!data?.path) return;
  const fb = state.fileBrowser;
  const lineSuffix = fb.lineStart
    ? fb.lineEnd && fb.lineEnd !== fb.lineStart
      ? `#L${fb.lineStart}-L${fb.lineEnd}`
      : `#L${fb.lineStart}`
    : "";
  try {
    await copyTextToClipboard(`${data.path}${lineSuffix}`);
    showToast("已复制文件路径");
  } catch {
    showToast("复制失败，请手动选中");
  }
});
el.fileViewerContent.addEventListener("click", async (ev) => {
  const copyBtn = ev.target.closest(".copy-code-btn");
  if (copyBtn) {
    try {
      await copyTextToClipboard(resolveCopyButtonText(copyBtn));
      flashCopyButton(copyBtn);
    } catch {
      showToast("复制失败，请手动选中");
    }
    return;
  }

  const lineBtn = ev.target.closest(".code-line-no");
  if (lineBtn && state.fileBrowser.fileData?.path) {
    const ln = Number(lineBtn.dataset.copyLine);
    if (Number.isInteger(ln) && ln > 0) {
      state.fileBrowser.lineStart = ln;
      state.fileBrowser.lineEnd = ln;
      renderFileViewer();
      try {
        await copyTextToClipboard(`${state.fileBrowser.fileData.path}#L${ln}`);
        showToast(`已复制第 ${ln} 行路径`);
      } catch {
        // Highlighting still works even if clipboard access is blocked.
      }
    }
    return;
  }

  const fileLink = ev.target.closest("a.md-file-link");
  if (fileLink && fileLink.dataset.filePath) {
    ev.preventDefault();
    const start = fileLink.dataset.lineStart ? Number(fileLink.dataset.lineStart) : null;
    const end = fileLink.dataset.lineEnd ? Number(fileLink.dataset.lineEnd) : start;
    openLocalFile(fileLink.dataset.filePath, {
      lineStart: start,
      lineEnd: end,
      basePath: fileLink.dataset.fileBase || state.fileBrowser.fileData?.parentPath || "",
    });
    return;
  }

  const img = ev.target.closest("img.md-inline-img");
  if (img) {
    openLightbox({
      src: img.currentSrc || img.src,
      caption: img.alt || img.dataset.filePath || "图片预览",
      downloadUrl: img.dataset.filePath ? `/api/files/raw?path=${encodeURIComponent(img.dataset.filePath)}&download=1` : img.src,
    });
  }
});

// Lightbox wiring (zoom buttons, wheel zoom, pinch-to-zoom, drag pan, double-tap)
el.closeLightboxBtn.addEventListener("click", closeLightbox);
el.lightboxZoomIn.addEventListener("click", () => setLightboxScale(lightboxState.scale * 1.3, { animate: true }));
el.lightboxZoomOut.addEventListener("click", () => setLightboxScale(lightboxState.scale / 1.3, { animate: true }));
el.lightboxZoomReset.addEventListener("click", () => resetLightboxZoom({ animate: true }));
el.lightboxBackdrop.addEventListener("click", (ev) => {
  if (ev.target === el.lightboxBackdrop) closeLightbox();
});

el.lightboxStage.addEventListener(
  "wheel",
  (ev) => {
    if (el.lightboxBackdrop.hidden) return;
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.16 : 1 / 1.16;
    setLightboxScale(lightboxState.scale * factor, {
      clientX: ev.clientX,
      clientY: ev.clientY,
      animate: false,
    });
  },
  { passive: false },
);

function getPinchMetrics() {
  const pts = [...lightboxState.pointers.values()];
  if (pts.length < 2) return null;
  const [a, b] = pts;
  return {
    dist: Math.hypot(b.x - a.x, b.y - a.y),
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
  };
}

el.lightboxStage.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 && ev.pointerType === "mouse") return;
  try {
    el.lightboxStage.setPointerCapture(ev.pointerId);
  } catch {
    // Ignore capture errors on synthetic events.
  }
  lightboxState.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  lightboxState.moved = false;

  if (lightboxState.pointers.size === 1) {
    lightboxState.panStart = {
      x: ev.clientX,
      y: ev.clientY,
      tx: lightboxState.tx,
      ty: lightboxState.ty,
    };
    lightboxState.pinchPrev = null;
    if (lightboxState.scale > 1.01) {
      el.lightboxStage.classList.add("dragging");
    }
  } else if (lightboxState.pointers.size === 2) {
    lightboxState.panStart = null;
    lightboxState.pinchPrev = getPinchMetrics();
    lightboxState.moved = true;
    el.lightboxStage.classList.remove("dragging");
  }
});

el.lightboxStage.addEventListener("pointermove", (ev) => {
  if (!lightboxState.pointers.has(ev.pointerId)) return;
  lightboxState.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

  if (lightboxState.pointers.size >= 2) {
    const curr = getPinchMetrics();
    const prev = lightboxState.pinchPrev;
    if (curr && prev && prev.dist > 8) {
      const ratio = curr.dist / prev.dist;
      lightboxState.tx += curr.midX - prev.midX;
      lightboxState.ty += curr.midY - prev.midY;
      setLightboxScale(lightboxState.scale * ratio, {
        clientX: curr.midX,
        clientY: curr.midY,
        animate: false,
      });
    }
    lightboxState.pinchPrev = curr;
    lightboxState.moved = true;
    return;
  }

  if (lightboxState.pointers.size === 1 && lightboxState.panStart && lightboxState.scale > 1.01) {
    const dx = ev.clientX - lightboxState.panStart.x;
    const dy = ev.clientY - lightboxState.panStart.y;
    if (Math.hypot(dx, dy) > 4) lightboxState.moved = true;
    lightboxState.tx = lightboxState.panStart.tx + dx;
    lightboxState.ty = lightboxState.panStart.ty + dy;
    applyLightboxTransform({ animate: false });
  }
});

function handleLightboxPointerEnd(ev) {
  if (!lightboxState.pointers.has(ev.pointerId)) return;
  const wasSingle = lightboxState.pointers.size === 1;
  lightboxState.pointers.delete(ev.pointerId);
  el.lightboxStage.classList.remove("dragging");

  if (lightboxState.pointers.size === 1) {
    const [remaining] = lightboxState.pointers.values();
    lightboxState.panStart = {
      x: remaining.x,
      y: remaining.y,
      tx: lightboxState.tx,
      ty: lightboxState.ty,
    };
    lightboxState.pinchPrev = null;
    return;
  }

  lightboxState.panStart = null;
  lightboxState.pinchPrev = null;

  if (wasSingle && !lightboxState.moved && ev.type === "pointerup") {
    const now = Date.now();
    const isDoubleTap =
      now - lightboxState.lastTapTime < 300 &&
      Math.hypot(ev.clientX - lightboxState.lastTapX, ev.clientY - lightboxState.lastTapY) < 32;
    if (isDoubleTap) {
      lightboxState.lastTapTime = 0;
      if (lightboxState.scale > 1.2) {
        resetLightboxZoom({ animate: true });
      } else {
        setLightboxScale(2.5, { clientX: ev.clientX, clientY: ev.clientY, animate: true });
      }
      return;
    }
    lightboxState.lastTapTime = now;
    lightboxState.lastTapX = ev.clientX;
    lightboxState.lastTapY = ev.clientY;

    // Tapping empty dark stage area at 1x closes the lightbox cleanly.
    if (ev.target === el.lightboxStage && lightboxState.scale <= 1.01) {
      closeLightbox();
    }
  }
}

el.lightboxStage.addEventListener("pointerup", handleLightboxPointerEnd);
el.lightboxStage.addEventListener("pointercancel", handleLightboxPointerEnd);

el.confirmCancelBtn.addEventListener("click", () => closeConfirmModal(false));
el.confirmBackdrop.addEventListener("click", () => closeConfirmModal(false));
el.confirmOkBtn.addEventListener("click", () => closeConfirmModal(true));
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    if (activeConfirmResolver) closeConfirmModal(false);
    else if (!el.lightboxBackdrop.hidden) closeLightbox();
    else if (!el.fileModal.hidden) closeFileModal();
    else if (!el.activitySheet.hidden) closeActivityDetail();
    else if (!el.quotaSheet.hidden) closeQuotaSheet();
    else if (!el.configSheet.hidden) closeConfigSheet();
    else if (el.attachMenu && !el.attachMenu.hidden) closeAttachMenu();
    else if (memePicker.isOpen()) memePicker.close();
    return;
  }
  if (!el.lightboxBackdrop.hidden && !activeConfirmResolver) {
    if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      setLightboxScale(lightboxState.scale * 1.3, { animate: true });
    } else if (ev.key === "-" || ev.key === "_") {
      ev.preventDefault();
      setLightboxScale(lightboxState.scale / 1.3, { animate: true });
    } else if (ev.key === "0") {
      ev.preventDefault();
      resetLightboxZoom({ animate: true });
    }
  }
});

el.viewport.addEventListener("scroll", () => {
  state.autoScroll = isNearBottom();
  el.scrollBottomBtn.hidden = state.autoScroll;
  if (
    !suppressAutoLoadOlder &&
    state.msgWindow.hasMore &&
    !state.msgWindow.loadingOlder &&
    el.viewport.scrollHeight > el.viewport.clientHeight + 80 &&
    el.viewport.scrollTop < 220
  ) {
    loadOlderMessages();
  }
});
el.scrollBottomBtn.addEventListener("click", () => {
  state.autoScroll = true;
  scrollToBottom(true);
});

el.messages.addEventListener(
  "error",
  (ev) => {
    const img = ev.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains("meme-sticker-img")) return;
    const sticker = img.closest(".meme-sticker");
    if (sticker) sticker.classList.add("is-missing");
  },
  true,
);

el.messages.addEventListener(
  "load",
  (ev) => {
    const img = ev.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains("meme-sticker-img")) return;
    const sticker = img.closest(".meme-sticker");
    if (sticker) sticker.classList.remove("is-missing");
  },
  true,
);

el.messages.addEventListener("click", async (ev) => {
  const fileTrigger = ev.target.closest("a.md-file-link, .tool-open-file-btn, .tool-file-path.clickable, .msg-file-chip");
  if (fileTrigger && fileTrigger.dataset.filePath) {
    ev.preventDefault();
    const start = fileTrigger.dataset.lineStart ? Number(fileTrigger.dataset.lineStart) : null;
    const end = fileTrigger.dataset.lineEnd ? Number(fileTrigger.dataset.lineEnd) : start;
    openLocalFile(fileTrigger.dataset.filePath, {
      lineStart: start,
      lineEnd: end,
      basePath: fileTrigger.dataset.fileBase || state.snapshot?.cwd || state.defaultCwd || "",
    });
    return;
  }

  const clickableImg = ev.target.closest(".msg-images img, img.md-inline-img, img.meme-sticker-img");
  if (clickableImg) {
    if (clickableImg.classList.contains("meme-sticker-img")) {
      const sticker = clickableImg.closest(".meme-sticker");
      if (sticker?.classList.contains("is-missing")) return;
    }
    if (clickableImg.classList.contains("lazy-error")) {
      imageLoader.loadNow(clickableImg);
      return;
    }
    const filePath = clickableImg.dataset.filePath || "";
    const resolvedSrc =
      clickableImg.dataset.fullUrl ||
      clickableImg.dataset.lazySrc ||
      clickableImg.currentSrc ||
      clickableImg.src;
    if (!resolvedSrc || resolvedSrc === LAZY_IMAGE_PLACEHOLDER) return;
    const memeId = clickableImg.closest(".meme-sticker")?.dataset.memeId || "";
    openLightbox({
      src: resolvedSrc,
      caption:
        clickableImg.alt && clickableImg.alt !== "attachment"
          ? clickableImg.alt
          : (filePath || memeId || "图片预览"),
      downloadUrl: filePath
        ? `/api/files/raw?path=${encodeURIComponent(filePath)}&download=1`
        : resolvedSrc,
    });
    return;
  }

  const copyMsgBtn = ev.target.closest(".copy-msg-btn");
  if (copyMsgBtn) {
    try {
      await copyTextToClipboard(copyMsgBtn.dataset.copy || "");
      flashCopyButton(copyMsgBtn, copyMsgBtn.querySelector("span") || copyMsgBtn);
    } catch {
      showToast("复制失败，请手动选中");
    }
    return;
  }

  const btn = ev.target.closest(".copy-code-btn");
  if (!btn) return;
  try {
    await copyTextToClipboard(resolveCopyButtonText(btn));
    flashCopyButton(btn);
  } catch {
    showToast("复制失败，请手动选中");
  }
});

function closeAttachMenu() {
  if (!el.attachMenu || el.attachMenu.hidden) return;
  el.attachMenu.hidden = true;
  el.attachBtn?.classList.remove("active");
  el.attachBtn?.setAttribute("aria-expanded", "false");
}

function toggleAttachMenu() {
  if (!el.attachMenu) {
    el.imageInput.click();
    return;
  }
  const willOpen = el.attachMenu.hidden;
  if (willOpen) {
    if (memePicker.isOpen()) memePicker.close();
    el.slashMenu.hidden = true;
    el.attachMenu.hidden = false;
    el.attachBtn?.classList.add("active");
    el.attachBtn?.setAttribute("aria-expanded", "true");
  } else {
    closeAttachMenu();
  }
}

el.attachBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  toggleAttachMenu();
});
el.attachImageOpt?.addEventListener("click", () => {
  closeAttachMenu();
  el.imageInput.click();
});
el.attachFileOpt?.addEventListener("click", () => {
  closeAttachMenu();
  el.fileInput.click();
});
el.memePickerBtn?.addEventListener("click", () => closeAttachMenu());
document.addEventListener("click", (ev) => {
  if (!el.attachMenu || el.attachMenu.hidden) return;
  if (el.attachMenu.contains(ev.target) || el.attachBtn.contains(ev.target)) return;
  closeAttachMenu();
});

el.imageInput.addEventListener("change", () => {
  addImageFiles(el.imageInput.files);
  el.imageInput.value = "";
});

const workspaceFileAccept = resolveWorkspaceFileInputAccept(navigator.userAgent);
if (workspaceFileAccept && el.fileInput) {
  el.fileInput.setAttribute("accept", workspaceFileAccept);
}

el.fileInput.addEventListener("change", () => {
  addWorkspaceFiles(el.fileInput.files);
  el.fileInput.value = "";
});

const memePicker = createMemePicker({
  triggerBtn: el.memePickerBtn,
  popoverEl: el.memePicker,
  backdropEl: el.memePickerBackdrop,
  api,
  askConfirm,
  showToast,
  onSelectShortcode(shortcode) {
    const hasText = Boolean(el.promptInput.value.trim());
    const hasAttachments = state.attachments.length > 0 || state.fileAttachments.length > 0;
    if (!hasText && !hasAttachments && !state.sending) {
      sendPromptPayload({ text: shortcode, images: [], clearComposer: false });
      return;
    }
    const cur = el.promptInput.value;
    const sep = cur && !/\s$/.test(cur) ? " " : "";
    el.promptInput.value = `${cur}${sep}${shortcode}`;
    autoResizeInput();
    el.promptInput.focus();
    const end = el.promptInput.value.length;
    el.promptInput.setSelectionRange(end, end);
  },
});

function splitPastedOrDroppedFiles(fileList) {
  const imageFiles = [];
  const otherFiles = [];
  for (const f of Array.from(fileList || [])) {
    if (!f) continue;
    if (f.type?.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(f.name || "")) {
      imageFiles.push(f);
    } else {
      otherFiles.push(f);
    }
  }
  return { imageFiles, otherFiles };
}

el.promptInput.addEventListener("paste", (ev) => {
  const files = ev.clipboardData?.files;
  if (files && files.length) {
    const { imageFiles, otherFiles } = splitPastedOrDroppedFiles(files);
    if (imageFiles.length) addImageFiles(imageFiles);
    if (otherFiles.length) addWorkspaceFiles(otherFiles);
  }
});

let dragOverDepth = 0;
el.composerForm.addEventListener("dragenter", (ev) => {
  if (!ev.dataTransfer?.types?.includes("Files")) return;
  ev.preventDefault();
  dragOverDepth++;
  el.composerForm.classList.add("drag-over");
});
el.composerForm.addEventListener("dragover", (ev) => {
  if (!ev.dataTransfer?.types?.includes("Files")) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
});
el.composerForm.addEventListener("dragleave", () => {
  dragOverDepth = Math.max(0, dragOverDepth - 1);
  if (dragOverDepth === 0) el.composerForm.classList.remove("drag-over");
});
el.composerForm.addEventListener("drop", (ev) => {
  ev.preventDefault();
  dragOverDepth = 0;
  el.composerForm.classList.remove("drag-over");
  const files = ev.dataTransfer?.files;
  if (files && files.length) {
    const { imageFiles, otherFiles } = splitPastedOrDroppedFiles(files);
    if (imageFiles.length) addImageFiles(imageFiles);
    if (otherFiles.length) addWorkspaceFiles(otherFiles);
  }
});

el.promptInput.addEventListener("input", () => {
  syncVisualViewport({ keepBottom: false });
  autoResizeInput();
  updateSlashMenu();
});

el.promptInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && !isTouchDevice()) {
    ev.preventDefault();
    sendCurrentPrompt();
  }
});

el.composerForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  sendCurrentPrompt();
});
el.stopBtn.addEventListener("click", cancelCurrentPrompt);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    scheduleViewportSync();
    // Only reconnect when the socket actually dropped (e.g. phone screen sleep);
    // avoid re-fetching and wiping DOM when returning from the photo picker.
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      connectWs();
    }
  }
});

// Boot
async function boot() {
  initTheme();
  initViewportSync();
  connectWs();
  fetchQuota({ force: false, silent: true });
  try {
    await refreshSessions();
    const hashMatch = location.hash.match(/^#session=(.+)$/);
    const hashId = hashMatch ? decodeURIComponent(hashMatch[1]) : null;
    const savedId = localStorage.getItem("agy_web_last_session");
    const ids = new Set(state.sessions.map((s) => s.sessionId));
    const target = (hashId && ids.has(hashId) && hashId) ||
      (savedId && ids.has(savedId) && savedId) ||
      state.sessions[0]?.sessionId;
    if (target) {
      await selectSession(target);
    } else {
      await createNewSession();
    }
  } catch (err) {
    showToast(`初始化失败：${err.message}`);
  }
}

boot();
