import { escapeHtml } from "./markdown.js";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_UPLOAD_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALL_CATEGORY = "__all__";
const DEFAULT_CATEGORY = "未分类";

function formatShortcode(meme) {
  const cleanTitle = String(meme?.title || "")
    .replace(/[\]\r\n]/g, "")
    .trim();
  if (cleanTitle && cleanTitle !== meme.id) {
    return `[meme:${meme.id}|${cleanTitle}]`;
  }
  return `[meme:${meme.id}]`;
}

function formatBytes(size) {
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function fileStem(name) {
  const base = String(name || "").split(/[\\/]/).pop() || "";
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(0, idx) : base;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片文件失败。"));
    reader.readAsDataURL(file);
  });
}

function sortCategories(categories) {
  return [...categories].sort((a, b) => {
    if (a === DEFAULT_CATEGORY && b !== DEFAULT_CATEGORY) return 1;
    if (b === DEFAULT_CATEGORY && a !== DEFAULT_CATEGORY) return -1;
    return a.localeCompare(b, "zh-CN");
  });
}

export function createMemePicker({
  triggerBtn,
  popoverEl,
  backdropEl,
  api,
  askConfirm,
  showToast,
  onSelectShortcode,
}) {
  const state = {
    open: false,
    loading: false,
    loadedOnce: false,
    error: "",
    memes: [],
    query: "",
    category: ALL_CATEGORY,
    uploadOpen: false,
    manageMode: false,
    uploading: false,
    uploadFile: null,
    uploadPreviewUrl: "",
  };

  let initialized = false;
  let els = null;

  function ensureShell() {
    if (initialized) return;
    initialized = true;
    popoverEl.innerHTML =
      `<div class="meme-picker-header">` +
      `<input type="search" class="meme-search-input" placeholder="搜索表情包…" autocomplete="off" aria-label="搜索表情包">` +
      `<div class="meme-header-actions">` +
      `<button type="button" class="meme-mode-btn meme-upload-toggle" title="上传新表情包">＋ 上传</button>` +
      `<button type="button" class="meme-mode-btn meme-manage-toggle" title="管理与删除表情包">管理</button>` +
      `<button type="button" class="icon-btn meme-close-btn" title="关闭" aria-label="关闭表情包面板">` +
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>` +
      `</button>` +
      `</div>` +
      `</div>` +
      `<form class="meme-upload-panel" hidden>` +
      `<input type="file" class="meme-upload-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>` +
      `<div class="meme-upload-top">` +
      `<button type="button" class="meme-upload-pick-btn">` +
      `<span class="meme-upload-preview" hidden><img alt="预览"></span>` +
      `<span class="meme-upload-pick-text">选择图片（PNG/JPG/WebP/GIF，≤10MB）</span>` +
      `</button>` +
      `</div>` +
      `<div class="meme-upload-fields">` +
      `<input type="text" class="meme-input meme-upload-title" placeholder="标题（默认取文件名）" maxlength="80" autocomplete="off">` +
      `<input type="text" class="meme-input meme-upload-id" placeholder="自定义 ID（可选，a-z / 0-9 / - / _）" maxlength="64" autocomplete="off">` +
      `<input type="text" class="meme-input meme-upload-category" list="meme-category-datalist" placeholder="分类（默认：未分类）" maxlength="40" autocomplete="off">` +
      `<input type="text" class="meme-input meme-upload-tags" placeholder="标签（逗号分隔，可选）" autocomplete="off">` +
      `<datalist id="meme-category-datalist"></datalist>` +
      `</div>` +
      `<div class="meme-upload-footer">` +
      `<span class="meme-upload-error" hidden></span>` +
      `<div class="meme-upload-btns">` +
      `<button type="button" class="secondary-btn meme-upload-cancel">取消</button>` +
      `<button type="submit" class="primary-btn meme-upload-submit">上传</button>` +
      `</div>` +
      `</div>` +
      `</form>` +
      `<div class="meme-category-bar" role="tablist" aria-label="表情包分类"></div>` +
      `<div class="meme-grid-wrap">` +
      `<div class="meme-grid" role="list"></div>` +
      `</div>`;

    els = {
      searchInput: popoverEl.querySelector(".meme-search-input"),
      uploadToggle: popoverEl.querySelector(".meme-upload-toggle"),
      manageToggle: popoverEl.querySelector(".meme-manage-toggle"),
      closeBtn: popoverEl.querySelector(".meme-close-btn"),
      uploadPanel: popoverEl.querySelector(".meme-upload-panel"),
      uploadFileInput: popoverEl.querySelector(".meme-upload-file"),
      uploadPickBtn: popoverEl.querySelector(".meme-upload-pick-btn"),
      uploadPreview: popoverEl.querySelector(".meme-upload-preview"),
      uploadPreviewImg: popoverEl.querySelector(".meme-upload-preview img"),
      uploadPickText: popoverEl.querySelector(".meme-upload-pick-text"),
      uploadTitle: popoverEl.querySelector(".meme-upload-title"),
      uploadId: popoverEl.querySelector(".meme-upload-id"),
      uploadCategory: popoverEl.querySelector(".meme-upload-category"),
      uploadTags: popoverEl.querySelector(".meme-upload-tags"),
      categoryDatalist: popoverEl.querySelector("#meme-category-datalist"),
      uploadError: popoverEl.querySelector(".meme-upload-error"),
      uploadCancel: popoverEl.querySelector(".meme-upload-cancel"),
      uploadSubmit: popoverEl.querySelector(".meme-upload-submit"),
      categoryBar: popoverEl.querySelector(".meme-category-bar"),
      grid: popoverEl.querySelector(".meme-grid"),
    };

    els.searchInput.addEventListener("input", () => {
      state.query = els.searchInput.value;
      renderGrid();
    });

    els.uploadToggle.addEventListener("click", () => {
      state.uploadOpen = !state.uploadOpen;
      if (state.uploadOpen) state.manageMode = false;
      syncHeaderState();
      renderGrid();
    });

    els.manageToggle.addEventListener("click", () => {
      state.manageMode = !state.manageMode;
      if (state.manageMode) state.uploadOpen = false;
      syncHeaderState();
      renderGrid();
    });

    els.closeBtn.addEventListener("click", () => close());

    els.uploadPickBtn.addEventListener("click", () => {
      if (!state.uploading) els.uploadFileInput.click();
    });

    els.uploadFileInput.addEventListener("change", () => {
      const file = els.uploadFileInput.files?.[0];
      if (!file) return;
      setUploadError("");
      if (file.size > MAX_UPLOAD_BYTES) {
        setUploadError("图片大小不能超过 10MB。");
        els.uploadFileInput.value = "";
        return;
      }
      if (file.type && !ALLOWED_UPLOAD_MIMES.has(file.type.toLowerCase())) {
        setUploadError("仅支持 PNG、JPEG、WebP、GIF 图片。");
        els.uploadFileInput.value = "";
        return;
      }
      if (state.uploadPreviewUrl) {
        URL.revokeObjectURL(state.uploadPreviewUrl);
      }
      state.uploadFile = file;
      state.uploadPreviewUrl = URL.createObjectURL(file);
      els.uploadPreviewImg.src = state.uploadPreviewUrl;
      els.uploadPreview.hidden = false;
      els.uploadPickText.textContent = `${file.name} (${formatBytes(file.size)})`;
      if (!els.uploadTitle.value.trim()) {
        els.uploadTitle.value = fileStem(file.name);
      }
    });

    els.uploadCancel.addEventListener("click", () => {
      resetUploadForm();
      state.uploadOpen = false;
      syncHeaderState();
    });

    els.uploadPanel.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (state.uploading) return;
      if (!state.uploadFile) {
        setUploadError("请先选择要上传的图片文件。");
        return;
      }
      setUploadError("");
      state.uploading = true;
      els.uploadSubmit.disabled = true;
      els.uploadSubmit.textContent = "上传中…";
      try {
        const dataUrl = await readFileAsDataUrl(state.uploadFile);
        const commaIdx = dataUrl.indexOf(",");
        const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        const tags = els.uploadTags.value
          .split(/[,，]/)
          .map((t) => t.trim())
          .filter(Boolean);
        const payload = {
          title: els.uploadTitle.value.trim() || fileStem(state.uploadFile.name),
          category: els.uploadCategory.value.trim() || DEFAULT_CATEGORY,
          tags,
          dataBase64,
          mimeType: state.uploadFile.type || "",
          filename: state.uploadFile.name,
        };
        const customId = els.uploadId.value.trim();
        if (customId) payload.id = customId;

        await api("/api/memes", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        resetUploadForm();
        state.uploadOpen = false;
        syncHeaderState();
        showToast("已上传表情包");
        await loadMemes();
      } catch (err) {
        setUploadError(err?.message || "上传失败，请重试。");
      } finally {
        state.uploading = false;
        els.uploadSubmit.disabled = false;
        els.uploadSubmit.textContent = "上传";
      }
    });

    els.categoryBar.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".meme-cat-pill");
      if (!btn) return;
      state.category = btn.dataset.category || ALL_CATEGORY;
      renderCategories();
      renderGrid();
    });

    els.grid.addEventListener("click", async (ev) => {
      const cell = ev.target.closest(".meme-cell");
      if (!cell) return;
      const memeId = cell.dataset.memeId;
      const meme = state.memes.find((m) => m.id === memeId);
      if (!meme) return;

      if (state.manageMode) {
        const confirmed = await askConfirm({
          title: "删除表情包",
          description: `确定删除「${meme.title}」(${meme.id}) 吗？图片文件也将从表情包目录中移除。`,
          confirmText: "删除",
          danger: true,
        });
        if (!confirmed) return;
        try {
          await api(`/api/memes/${encodeURIComponent(meme.id)}`, { method: "DELETE" });
          showToast("已删除表情包");
          await loadMemes();
        } catch (err) {
          showToast(`删除失败：${err?.message || "未知错误"}`);
        }
        return;
      }

      const shortcode = formatShortcode(meme);
      close();
      onSelectShortcode(shortcode, meme);
    });

    els.grid.addEventListener(
      "error",
      (ev) => {
        const img = ev.target;
        if (!(img instanceof HTMLImageElement) || !img.classList.contains("meme-cell-img")) return;
        img.closest(".meme-cell")?.classList.add("is-missing");
      },
      true,
    );
  }

  function setUploadError(msg) {
    if (!els) return;
    if (msg) {
      els.uploadError.textContent = msg;
      els.uploadError.hidden = false;
    } else {
      els.uploadError.textContent = "";
      els.uploadError.hidden = true;
    }
  }

  function resetUploadForm() {
    if (state.uploadPreviewUrl) {
      URL.revokeObjectURL(state.uploadPreviewUrl);
      state.uploadPreviewUrl = "";
    }
    state.uploadFile = null;
    if (!els) return;
    els.uploadFileInput.value = "";
    els.uploadPreview.hidden = true;
    els.uploadPreviewImg.src = "";
    els.uploadPickText.textContent = "选择图片（PNG/JPG/WebP/GIF，≤10MB）";
    els.uploadTitle.value = "";
    els.uploadId.value = "";
    els.uploadCategory.value = "";
    els.uploadTags.value = "";
    setUploadError("");
  }

  function syncHeaderState() {
    if (!els) return;
    els.uploadPanel.hidden = !state.uploadOpen;
    els.uploadToggle.classList.toggle("active", state.uploadOpen);
    els.manageToggle.classList.toggle("active", state.manageMode);
    els.manageToggle.textContent = state.manageMode ? "完成" : "管理";
    els.grid.classList.toggle("is-manage", state.manageMode);
  }

  function getCategories() {
    const set = new Set();
    for (const m of state.memes) {
      set.add(m.category || DEFAULT_CATEGORY);
    }
    return sortCategories(set);
  }

  function renderCategories() {
    if (!els) return;
    const cats = getCategories();
    if (state.category !== ALL_CATEGORY && !cats.includes(state.category)) {
      state.category = ALL_CATEGORY;
    }
    els.categoryDatalist.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}"></option>`).join("");

    const pills = [
      { key: ALL_CATEGORY, label: "全部" },
      ...cats.map((c) => ({ key: c, label: c })),
    ];
    els.categoryBar.innerHTML = pills
      .map(
        (p) =>
          `<button type="button" role="tab" class="meme-cat-pill${state.category === p.key ? " active" : ""}" ` +
          `aria-selected="${state.category === p.key ? "true" : "false"}" ` +
          `data-category="${escapeHtml(p.key)}">${escapeHtml(p.label)}</button>`,
      )
      .join("");
  }

  function getFilteredMemes() {
    const q = state.query.trim().toLowerCase();
    return state.memes.filter((m) => {
      if (state.category !== ALL_CATEGORY && (m.category || DEFAULT_CATEGORY) !== state.category) {
        return false;
      }
      if (!q) return true;
      const haystack = [m.id, m.title, m.category, ...(Array.isArray(m.tags) ? m.tags : [])]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }

  function renderGrid() {
    if (!els) return;
    syncHeaderState();

    if (state.loading && !state.loadedOnce) {
      els.grid.innerHTML = `<div class="meme-empty">加载表情包中…</div>`;
      return;
    }
    if (state.error) {
      els.grid.innerHTML = `<div class="meme-empty is-error">${escapeHtml(state.error)}</div>`;
      return;
    }
    const list = getFilteredMemes();
    if (!list.length) {
      const msg = state.memes.length
        ? "没有匹配的表情包"
        : "还没有表情包，点右上角「＋ 上传」添加一个吧";
      els.grid.innerHTML = `<div class="meme-empty">${escapeHtml(msg)}</div>`;
      return;
    }

    els.grid.innerHTML = list
      .map((m) => {
        const safeId = escapeHtml(m.id);
        const safeTitle = escapeHtml(m.title || m.id);
        const imgUrl = escapeHtml(m.url || `/api/memes/${encodeURIComponent(m.id)}/image`);
        const deleteBadge = state.manageMode
          ? `<span class="meme-cell-delete" aria-hidden="true">×</span>`
          : "";
        return (
          `<button type="button" role="listitem" class="meme-cell" data-meme-id="${safeId}" title="${safeTitle} (${safeId})">` +
          deleteBadge +
          `<span class="meme-cell-thumb">` +
          `<img class="meme-cell-img" src="${imgUrl}" alt="${safeTitle}" loading="lazy">` +
          `<span class="meme-cell-missing-label">${safeId}</span>` +
          `</span>` +
          `<span class="meme-cell-title">${safeTitle}</span>` +
          `</button>`
        );
      })
      .join("");
  }

  async function loadMemes() {
    state.loading = true;
    state.error = "";
    renderGrid();
    try {
      const data = await api("/api/memes");
      state.memes = Array.isArray(data?.memes) ? data.memes : [];
      state.loadedOnce = true;
    } catch (err) {
      state.error = `加载失败：${err?.message || "未知错误"}`;
    } finally {
      state.loading = false;
      renderCategories();
      renderGrid();
    }
  }

  function open() {
    ensureShell();
    state.open = true;
    popoverEl.hidden = false;
    if (backdropEl) backdropEl.hidden = false;
    triggerBtn.classList.add("active");
    triggerBtn.setAttribute("aria-expanded", "true");
    loadMemes();
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    state.manageMode = false;
    popoverEl.hidden = true;
    if (backdropEl) backdropEl.hidden = true;
    triggerBtn.classList.remove("active");
    triggerBtn.setAttribute("aria-expanded", "false");
    syncHeaderState();
  }

  function toggle() {
    if (state.open) close();
    else open();
  }

  triggerBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggle();
  });

  if (backdropEl) {
    backdropEl.addEventListener("click", () => close());
  }

  document.addEventListener("pointerdown", (ev) => {
    if (!state.open) return;
    // Keep picker open while confirm modal is active above it.
    const confirmModal = document.getElementById("confirm-modal");
    if (confirmModal && !confirmModal.hidden) return;
    const target = ev.target;
    if (popoverEl.contains(target) || triggerBtn.contains(target)) return;
    close();
  });

  return {
    open,
    close,
    toggle,
    isOpen: () => state.open,
    refresh: () => loadMemes(),
  };
}
