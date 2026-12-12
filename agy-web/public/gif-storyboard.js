// Pure-JS GIF87a/GIF89a frame decoder & browser storyboard contact-sheet builder.
// Zero external dependencies; works in both browsers and Bun/Node unit tests.

const INTERLACE_STARTS = [0, 4, 2, 1];
const INTERLACE_STEPS = [8, 8, 4, 2];

export function isGifBytes(bytes) {
  if (!bytes || bytes.length < 6) return false;
  return (
    bytes[0] === 0x47 && // G
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x38 && // 8
    (bytes[4] === 0x37 || bytes[4] === 0x39) && // 7 or 9
    bytes[5] === 0x61 // a
  );
}

export function detectImageMimeFromBytes(bytes) {
  if (!bytes || bytes.length < 3) return "";
  if (isGifBytes(bytes)) return "image/gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return "";
}

export function selectKeyframeIndices(frameCount, maxFrames = 9) {
  const total = Math.max(0, Math.floor(Number(frameCount) || 0));
  const cap = Math.max(2, Math.floor(Number(maxFrames) || 9));
  if (total <= 1) return [];
  if (total <= cap) {
    return Array.from({ length: total }, (_, i) => i);
  }
  const indices = [];
  for (let k = 0; k < cap; k++) {
    const idx = Math.round((k * (total - 1)) / (cap - 1));
    if (indices.length === 0 || indices[indices.length - 1] !== idx) {
      indices.push(idx);
    }
  }
  return indices;
}

export function computeStoryboardGrid(sampleCount, frameWidth = 1, frameHeight = 1) {
  const n = Math.max(1, Math.floor(Number(sampleCount) || 1));
  const aspect = frameHeight > 0 ? frameWidth / frameHeight : 1;
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return aspect > 1.45 ? { cols: 1, rows: 2 } : { cols: 2, rows: 1 };
  if (n === 3) return aspect > 1.75 ? { cols: 1, rows: 3 } : { cols: 3, rows: 1 };
  if (n === 4) return { cols: 2, rows: 2 };
  if (n <= 6) return aspect < 0.65 ? { cols: 3, rows: 2 } : { cols: 3, rows: 2 };
  return { cols: 3, rows: Math.ceil(n / 3) };
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function skipSubBlocks(bytes, pos) {
  const len = bytes.length;
  while (pos < len) {
    const size = bytes[pos++];
    if (size === 0) break;
    pos += size;
  }
  return Math.min(pos, len);
}

function readSubBlocks(bytes, pos) {
  const chunks = [];
  let total = 0;
  const len = bytes.length;
  while (pos < len) {
    const size = bytes[pos++];
    if (size === 0) break;
    const end = Math.min(pos + size, len);
    chunks.push(bytes.subarray(pos, end));
    total += end - pos;
    pos = end;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  return { data: merged, nextPos: pos };
}

function normalizeDelayCs(rawCs) {
  // Match browser GIF playback behavior: delays <= 1cs (<= 10ms) default to 10cs (100ms).
  return rawCs <= 1 ? 10 : rawCs;
}

export function parseGifMetadata(bytes) {
  if (!isGifBytes(bytes) || bytes.length < 13) return null;
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  if (width <= 0 || height <= 0) return null;

  let pos = 13;
  const packed = bytes[10];
  if (packed & 0x80) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }

  let frameCount = 0;
  const frameDelaysCs = [];
  const frameStartTimesSec = [];
  let pendingDelayCs = 10;
  let elapsedCs = 0;

  while (pos < bytes.length) {
    const block = bytes[pos++];
    if (block === 0x3b) break; // Trailer
    if (block === 0x21) {
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos + 5 <= bytes.length && bytes[pos] === 4) {
        pendingDelayCs = normalizeDelayCs(readU16LE(bytes, pos + 2));
      }
      pos = skipSubBlocks(bytes, pos);
    } else if (block === 0x2c) {
      if (pos + 9 > bytes.length) break;
      const lpacked = bytes[pos + 8];
      pos += 9;
      if (lpacked & 0x80) {
        pos += 3 * (1 << ((lpacked & 0x07) + 1));
      }
      if (pos >= bytes.length) break;
      pos += 1; // LZW minimum code size
      pos = skipSubBlocks(bytes, pos);

      frameStartTimesSec.push(elapsedCs / 100);
      frameDelaysCs.push(pendingDelayCs);
      elapsedCs += pendingDelayCs;
      pendingDelayCs = 10;
      frameCount++;
    } else {
      break;
    }
  }

  return {
    width,
    height,
    frameCount,
    durationSec: Number((elapsedCs / 100).toFixed(2)),
    frameDelaysCs,
    frameStartTimesSec,
  };
}

function lzwDecode(minCodeSize, compressed, pixelCount) {
  const out = new Uint8Array(pixelCount);
  if (minCodeSize < 2 || minCodeSize > 11 || pixelCount <= 0) return out;

  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);

  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = eoiCode + 1;
  let prevCode = -1;
  let firstChar = 0;

  let bitBuf = 0;
  let bitCount = 0;
  let bytePos = 0;
  let outPos = 0;

  while (outPos < pixelCount) {
    while (bitCount < codeSize) {
      if (bytePos >= compressed.length) return out;
      bitBuf |= compressed[bytePos++] << bitCount;
      bitCount += 8;
    }
    const code = bitBuf & codeMask;
    bitBuf >>>= codeSize;
    bitCount -= codeSize;

    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      available = eoiCode + 1;
      prevCode = -1;
      continue;
    }
    if (code === eoiCode) break;

    if (prevCode === -1) {
      if (code >= clearCode) break;
      out[outPos++] = code;
      prevCode = code;
      firstChar = code;
      continue;
    }

    let inCode = code;
    let top = 0;
    if (code === available) {
      stack[top++] = firstChar;
      inCode = prevCode;
    } else if (code > available) {
      break;
    }

    while (inCode >= clearCode) {
      if (top >= stack.length) break;
      stack[top++] = suffix[inCode];
      inCode = prefix[inCode];
    }
    firstChar = inCode & 0xff;
    stack[top++] = firstChar;

    if (available < 4096) {
      prefix[available] = prevCode;
      suffix[available] = firstChar;
      available++;
      if ((available & codeMask) === 0 && available < 4096) {
        codeSize++;
        codeMask = (1 << codeSize) - 1;
      }
    }
    prevCode = code;

    while (top > 0 && outPos < pixelCount) {
      out[outPos++] = stack[--top];
    }
  }
  return out;
}

export function decodeGifSampledFrames(bytes, { maxFrames = 9 } = {}) {
  const meta = parseGifMetadata(bytes);
  if (!meta || meta.frameCount <= 1) return null;

  const targetIndices = selectKeyframeIndices(meta.frameCount, maxFrames);
  const targetSet = new Set(targetIndices);
  const lastTarget = targetIndices[targetIndices.length - 1];

  const { width, height } = meta;
  let pos = 13;
  const gPacked = bytes[10];
  let gct = null;
  if (gPacked & 0x80) {
    const gctBytes = 3 * (1 << ((gPacked & 0x07) + 1));
    gct = bytes.subarray(pos, pos + gctBytes);
    pos += gctBytes;
  }

  const canvas = new Uint8ClampedArray(width * height * 4);
  let prevBackup = null;

  let disposal = 0;
  let hasTransparent = false;
  let transparentIdx = -1;
  let pendingDelayCs = 10;
  let elapsedCs = 0;
  let frameIndex = 0;

  const frames = [];

  while (pos < bytes.length && frameIndex <= lastTarget) {
    const block = bytes[pos++];
    if (block === 0x3b) break;
    if (block === 0x21) {
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos + 5 <= bytes.length && bytes[pos] === 4) {
        const gcePacked = bytes[pos + 1];
        disposal = (gcePacked >> 2) & 0x07;
        hasTransparent = (gcePacked & 0x01) !== 0;
        pendingDelayCs = normalizeDelayCs(readU16LE(bytes, pos + 2));
        transparentIdx = bytes[pos + 4];
      }
      pos = skipSubBlocks(bytes, pos);
    } else if (block === 0x2c) {
      if (pos + 9 > bytes.length) break;
      const left = readU16LE(bytes, pos);
      const top = readU16LE(bytes, pos + 2);
      const fw = readU16LE(bytes, pos + 4);
      const fh = readU16LE(bytes, pos + 6);
      const lPacked = bytes[pos + 8];
      pos += 9;

      let ct = gct;
      if (lPacked & 0x80) {
        const lctBytes = 3 * (1 << ((lPacked & 0x07) + 1));
        ct = bytes.subarray(pos, pos + lctBytes);
        pos += lctBytes;
      }
      const interlaced = (lPacked & 0x40) !== 0;
      if (pos >= bytes.length) break;
      const minCodeSize = bytes[pos++];
      const { data: compressed, nextPos } = readSubBlocks(bytes, pos);
      pos = nextPos;

      if (disposal === 3) {
        prevBackup = new Uint8ClampedArray(canvas);
      }

      if (ct && fw > 0 && fh > 0) {
        const indices = lzwDecode(minCodeSize, compressed, fw * fh);
        let srcIdx = 0;

        const paintRow = (localY) => {
          const dstY = top + localY;
          if (dstY < 0 || dstY >= height) {
            srcIdx += fw;
            return;
          }
          const rowOff = dstY * width;
          for (let lx = 0; lx < fw; lx++) {
            const colorIdx = indices[srcIdx++];
            if (hasTransparent && colorIdx === transparentIdx) continue;
            const dstX = left + lx;
            if (dstX < 0 || dstX >= width) continue;
            const cOff = colorIdx * 3;
            if (cOff + 2 >= ct.length) continue;
            const pOff = (rowOff + dstX) * 4;
            canvas[pOff] = ct[cOff];
            canvas[pOff + 1] = ct[cOff + 1];
            canvas[pOff + 2] = ct[cOff + 2];
            canvas[pOff + 3] = 255;
          }
        };

        if (interlaced) {
          for (let pass = 0; pass < 4; pass++) {
            for (let ly = INTERLACE_STARTS[pass]; ly < fh; ly += INTERLACE_STEPS[pass]) {
              paintRow(ly);
            }
          }
        } else {
          for (let ly = 0; ly < fh; ly++) {
            paintRow(ly);
          }
        }
      }

      if (targetSet.has(frameIndex)) {
        frames.push({
          index: frameIndex,
          timeSec: Number((elapsedCs / 100).toFixed(2)),
          rgba: new Uint8ClampedArray(canvas),
        });
      }

      // Apply disposal for next frame.
      if (disposal === 2) {
        const x0 = Math.max(0, left);
        const y0 = Math.max(0, top);
        const x1 = Math.min(width, left + fw);
        const y1 = Math.min(height, top + fh);
        for (let y = y0; y < y1; y++) {
          let pOff = (y * width + x0) * 4;
          for (let x = x0; x < x1; x++) {
            canvas[pOff] = 0;
            canvas[pOff + 1] = 0;
            canvas[pOff + 2] = 0;
            canvas[pOff + 3] = 0;
            pOff += 4;
          }
        }
      } else if (disposal === 3 && prevBackup) {
        canvas.set(prevBackup);
      }

      elapsedCs += pendingDelayCs;
      disposal = 0;
      hasTransparent = false;
      transparentIdx = -1;
      pendingDelayCs = 10;
      prevBackup = null;
      frameIndex++;
    } else {
      break;
    }
  }

  if (frames.length <= 1) return null;
  return {
    width,
    height,
    frameCount: meta.frameCount,
    durationSec: meta.durationSec,
    frames,
  };
}

function drawBadge(ctx, text, x, y, cellW) {
  const fontSize = Math.max(11, Math.min(15, Math.round(cellW * 0.045)));
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
  const metrics = ctx.measureText(text);
  const padX = 6;
  const padY = 3;
  const boxW = Math.ceil(metrics.width + padX * 2);
  const boxH = fontSize + padY * 2;
  ctx.fillStyle = "rgba(15, 18, 25, 0.78)";
  ctx.fillRect(x, y, boxW, boxH);
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "top";
  ctx.fillText(text, x + padX, y + padY);
}

function formatSec(sec) {
  if (!Number.isFinite(sec)) return "0.0s";
  return `${sec.toFixed(1)}s`;
}

async function decodeWithNativeImageDecoder(bytes, meta, targetIndices) {
  if (typeof globalThis.ImageDecoder !== "function") return null;
  let decoder = null;
  try {
    decoder = new globalThis.ImageDecoder({ data: bytes, type: "image/gif" });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    const nativeCount = Number(track?.frameCount || 0);
    if (nativeCount <= 1) return null;
    const indices = selectKeyframeIndices(nativeCount, targetIndices.length || 9);
    const bitmaps = [];
    for (const idx of indices) {
      const { image } = await decoder.decode({ frameIndex: idx });
      const timeSec =
        meta?.frameStartTimesSec?.[idx] !== undefined
          ? meta.frameStartTimesSec[idx]
          : Number(((image.timestamp || 0) / 1e6).toFixed(2));
      bitmaps.push({ index: idx, timeSec, videoFrame: image });
    }
    return {
      width: bitmaps[0].videoFrame.displayWidth || meta.width,
      height: bitmaps[0].videoFrame.displayHeight || meta.height,
      frameCount: nativeCount,
      durationSec: meta.durationSec,
      bitmaps,
    };
  } catch {
    return null;
  } finally {
    try {
      decoder?.close?.();
    } catch {
      // Ignore close errors.
    }
  }
}

export async function buildGifStoryboardInBrowser(bytes, { maxFrames = 9, maxEdge = 1600, quality = 0.85 } = {}) {
  if (typeof document === "undefined") return null;
  const meta = parseGifMetadata(bytes);
  if (!meta || meta.frameCount <= 1) return null;

  const targetIndices = selectKeyframeIndices(meta.frameCount, maxFrames);
  if (targetIndices.length <= 1) return null;

  const nativeDecoded = await decodeWithNativeImageDecoder(bytes, meta, targetIndices);
  let width = meta.width;
  let height = meta.height;
  let frameCount = meta.frameCount;
  let durationSec = meta.durationSec;
  let sampledFrames = null;

  if (nativeDecoded) {
    width = nativeDecoded.width;
    height = nativeDecoded.height;
    frameCount = nativeDecoded.frameCount;
    durationSec = nativeDecoded.durationSec;
  } else {
    const pureDecoded = decodeGifSampledFrames(bytes, { maxFrames });
    if (!pureDecoded || pureDecoded.frames.length <= 1) return null;
    width = pureDecoded.width;
    height = pureDecoded.height;
    frameCount = pureDecoded.frameCount;
    durationSec = pureDecoded.durationSec;
    sampledFrames = pureDecoded.frames;
  }

  try {
    const count = nativeDecoded ? nativeDecoded.bitmaps.length : sampledFrames.length;
    const { cols, rows } = computeStoryboardGrid(count, width, height);
    const gap = 4;

    // Fit entire storyboard within maxEdge while keeping individual cells crisp.
    const maxCellW = Math.floor((maxEdge - gap * (cols + 1)) / cols);
    const maxCellH = Math.floor((maxEdge - gap * (rows + 1)) / rows);
    const scale = Math.min(1, maxCellW / width, maxCellH / height);
    const cellW = Math.max(1, Math.round(width * scale));
    const cellH = Math.max(1, Math.round(height * scale));

    const sheetW = cols * cellW + gap * (cols + 1);
    const sheetH = rows * cellH + gap * (rows + 1);

    const sheet = document.createElement("canvas");
    sheet.width = sheetW;
    sheet.height = sheetH;
    const ctx = sheet.getContext("2d");
    if (!ctx) return null;

    ctx.fillStyle = "#181b22";
    ctx.fillRect(0, 0, sheetW, sheetH);

    let scratch = null;
    let scratchCtx = null;
    if (!nativeDecoded) {
      scratch = document.createElement("canvas");
      scratch.width = width;
      scratch.height = height;
      scratchCtx = scratch.getContext("2d");
      if (!scratchCtx) return null;
    }

    for (let i = 0; i < count; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const dx = gap + col * (cellW + gap);
      const dy = gap + row * (cellH + gap);

      // Neutral white backdrop for GIFs with transparent areas.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(dx, dy, cellW, cellH);

      let timeSec = 0;
      if (nativeDecoded) {
        const entry = nativeDecoded.bitmaps[i];
        timeSec = entry.timeSec;
        ctx.drawImage(entry.videoFrame, dx, dy, cellW, cellH);
      } else {
        const entry = sampledFrames[i];
        timeSec = entry.timeSec;
        const imgData = new ImageData(entry.rgba, width, height);
        scratchCtx.putImageData(imgData, 0, 0);
        ctx.drawImage(scratch, dx, dy, cellW, cellH);
      }

      drawBadge(ctx, `${i + 1}/${count} · ${formatSec(timeSec)}`, dx + 4, dy + 4, cellW);
    }

    const dataUrl = sheet.toDataURL("image/jpeg", quality);
    const base64 = dataUrl.split(",")[1] || "";
    if (!base64) return null;

    return {
      mimeType: "image/jpeg",
      data: base64,
      frameCount,
      sampledCount: count,
      durationSec,
      cols,
      rows,
    };
  } finally {
    if (nativeDecoded) {
      for (const entry of nativeDecoded.bitmaps) {
        try {
          entry.videoFrame?.close?.();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
}
