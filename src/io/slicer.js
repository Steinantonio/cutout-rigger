// Image loading, alpha-island detection, and spritesheet / parts-sheet slicing (zero dependencies)

export function findAlphaIslands(
  rgba,
  width,
  height,
  { alphaThreshold = 20, minArea = 64, pad = 2 } = {}
) {
  const total = width * height;
  if (!rgba || width <= 0 || height <= 0 || rgba.length < total * 4) return [];

  const thr = alphaThreshold > 0 ? alphaThreshold : 1;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  const islands = [];

  for (let start = 0; start < total; start++) {
    if (visited[start] || rgba[start * 4 + 3] < thr) continue;

    visited[start] = 1;
    let sp = 0;
    stack[sp++] = start;

    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    let area = 0;

    while (sp > 0) {
      const p = stack[--sp];
      const px = p % width;
      const py = (p - px) / width;

      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      area++;

      const y0 = py > 0 ? py - 1 : 0;
      const y1 = py + 1 < height ? py + 1 : height - 1;
      const x0 = px > 0 ? px - 1 : 0;
      const x1 = px + 1 < width ? px + 1 : width - 1;

      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = row + nx;
          if (!visited[ni] && rgba[ni * 4 + 3] >= thr) {
            visited[ni] = 1;
            stack[sp++] = ni;
          }
        }
      }
    }

    if (area < minArea) continue;

    const x0 = Math.max(0, minX - pad);
    const y0 = Math.max(0, minY - pad);
    const x1 = Math.min(width, maxX + 1 + pad);
    const y1 = Math.min(height, maxY + 1 + pad);
    islands.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, area });
  }

  // Sort by row bands (top-to-bottom, then left-to-right within each band)
  islands.sort((a, b) => a.y - b.y || a.x - b.x);
  const bands = [];
  for (const box of islands) {
    const lastBand = bands[bands.length - 1];
    if (lastBand && box.y < lastBand.anchorY + Math.min(lastBand.anchorH, box.h) * 0.6) {
      lastBand.items.push(box);
    } else {
      bands.push({ anchorY: box.y, anchorH: box.h, items: [box] });
    }
  }

  const ordered = [];
  for (const band of bands) {
    band.items.sort((a, b) => a.x - b.x || a.y - b.y);
    for (const item of band.items) ordered.push(item);
  }
  return ordered;
}

export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () =>
      reject(reader.error || new Error(`Failed to read file: ${file?.name || "unknown"}`));
    reader.readAsDataURL(file);
  });
}

export function dataUrlToImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image"));
    img.src = dataUrl;
  });
}

export async function loadAssetsMap(assets) {
  const imgs = {};
  const imgSizes = {};
  if (!assets || typeof assets !== "object") return { imgs, imgSizes };

  await Promise.all(
    Object.entries(assets).map(async ([key, src]) => {
      if (typeof src !== "string" || !src) return;
      try {
        const im = await dataUrlToImage(src);
        imgs[key] = im;
        imgSizes[key] = [im.naturalWidth || im.width, im.naturalHeight || im.height];
      } catch {
        // Ignore missing/broken asset images so remaining parts still render
      }
    })
  );

  return { imgs, imgSizes };
}

function extractRect(val) {
  if (Array.isArray(val) && val.length >= 4) {
    const [x, y, w, h] = val.map(Number);
    if ([x, y, w, h].every(Number.isFinite)) return { x, y, w, h };
    return null;
  }
  if (val && typeof val === "object") {
    if (val.frame && typeof val.frame === "object") return extractRect(val.frame);
    const x = Number(val.x);
    const y = Number(val.y);
    const w = Number(val.w ?? val.width);
    const h = Number(val.h ?? val.height);
    if ([x, y, w, h].every(Number.isFinite)) return { x, y, w, h };
  }
  return null;
}

function normalizeRectEntries(rects, basePrefix) {
  if (!rects) return [];
  if (Array.isArray(rects)) {
    const out = [];
    rects.forEach((item, idx) => {
      const r = extractRect(item);
      if (!r) return;
      const name = (item && typeof item === "object" && item.name) || `${basePrefix}_${idx + 1}`;
      out.push({ name: String(name), ...r });
    });
    return out;
  }
  if (typeof rects === "object") {
    const out = [];
    for (const [key, val] of Object.entries(rects)) {
      const r = extractRect(val);
      if (r) out.push({ name: key, ...r });
    }
    if (out.length) return out;
    const nested = rects.crops || rects.frames || rects.parts || rects.rects;
    if (nested && typeof nested === "object") {
      return normalizeRectEntries(nested, basePrefix);
    }
  }
  return [];
}

export function sliceImageByRects(img, rects, basePrefix = "part") {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  if (!imgW || !imgH) return [];

  const entries = normalizeRectEntries(rects, basePrefix);
  const results = [];

  for (const entry of entries) {
    const x = Math.max(0, Math.floor(entry.x));
    const y = Math.max(0, Math.floor(entry.y));
    const x1 = Math.min(imgW, Math.ceil(entry.x + entry.w));
    const y1 = Math.min(imgH, Math.ceil(entry.y + entry.h));
    const w = x1 - x;
    const h = y1 - y;
    if (w <= 0 || h <= 0) continue;

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, x, y, w, h, 0, 0, w, h);

    results.push({
      name: entry.name,
      dataUrl: canvas.toDataURL("image/png"),
      w,
      h,
    });
  }

  return results;
}

export function autoSliceSheet(img, opts = {}) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return [];

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const islands = findAlphaIslands(data, w, h, opts);
  return sliceImageByRects(img, islands, opts.prefix || "part");
}
