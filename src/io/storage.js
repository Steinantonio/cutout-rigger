// Local storage (IndexedDB model library), file/folder import, and .rigpack.json builder

import { normalizeProject, createModelFromParts } from "../core/schema.js";
import { fileToDataUrl, dataUrlToImage, autoSliceSheet, sliceImageByRects } from "./slicer.js";

const DB_NAME = "cutout-rigger-db";
const DB_VERSION = 1;
const STORE_MODELS = "models";

const IMAGE_EXT_RE = /\.(png|webp|jpe?g|gif)$/i;

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is not available in this environment"));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MODELS)) {
        db.createObjectStore(STORE_MODELS, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error("Failed to open IndexedDB"));
    };
  });
  return dbPromise;
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
  });
}

function stripExt(filename) {
  return String(filename || "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.[^.]+$/, "");
}

function isJsonFile(file) {
  const name = String(file?.name || "");
  return name.toLowerCase().endsWith(".json") || file?.type === "application/json";
}

function isImageFile(file) {
  const name = String(file?.name || "");
  return (Boolean(file?.type) && file.type.startsWith("image/")) || IMAGE_EXT_RE.test(name);
}

function isRigJson(obj) {
  return Boolean(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      ((obj.bones && typeof obj.bones === "object") ||
        (obj.rig && typeof obj.rig === "object" && obj.rig.bones && typeof obj.rig.bones === "object"))
  );
}

function buildPartsAndAssets(items) {
  const used = new Set(["root"]);
  const parts = [];
  const assets = {};
  items.forEach((item, idx) => {
    let base = String(item.name || `part_${idx + 1}`)
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!base) base = `part_${idx + 1}`;
    let key = base;
    let c = 2;
    while (used.has(key)) key = `${base}_${c++}`;
    used.add(key);

    parts.push({ name: key, imgKey: key, w: item.w, h: item.h });
    assets[key] = item.dataUrl;
  });
  return { parts, assets };
}

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("Invalid data URL");
  const header = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const mime = mimeMatch ? mimeMatch[1] : "image/png";
  if (/;base64/i.test(header)) {
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(body)], { type: mime });
}

export async function listModels() {
  const db = await openDb();
  const tx = db.transaction(STORE_MODELS, "readonly");
  const rows = (await reqPromise(tx.objectStore(STORE_MODELS).getAll())) || [];
  return rows
    .map(rec => ({
      id: rec.id,
      name: rec.name || rec.model?.meta?.name || "untitled-model",
      updatedAt: rec.updatedAt || 0,
      boneCount: Object.keys(rec.model?.bones || {}).filter(k => k !== "root").length,
      animCount: Object.keys(rec.model?.anims || {}).length,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getModelRecord(id) {
  if (!id) return null;
  const db = await openDb();
  const tx = db.transaction(STORE_MODELS, "readonly");
  const rec = await reqPromise(tx.objectStore(STORE_MODELS).get(id));
  if (!rec) return null;
  return {
    id: rec.id,
    name: rec.name || rec.model?.meta?.name || "untitled-model",
    updatedAt: rec.updatedAt || 0,
    model: rec.model,
    assets: rec.assets || {},
  };
}

export async function saveModelRecord({ id, name, model, assets }) {
  const db = await openDb();
  const recId = id || "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
  const cleanModel = model && typeof model === "object" ? { ...model } : {};
  delete cleanModel.assets;

  const record = {
    id: recId,
    name: name || cleanModel.meta?.name || "untitled-model",
    updatedAt: Date.now(),
    model: cleanModel,
    assets: assets && typeof assets === "object" ? assets : {},
  };

  const tx = db.transaction(STORE_MODELS, "readwrite");
  await reqPromise(tx.objectStore(STORE_MODELS).put(record));
  return record;
}

export async function deleteModelRecord(id) {
  if (!id) return;
  const db = await openDb();
  const tx = db.transaction(STORE_MODELS, "readwrite");
  await reqPromise(tx.objectStore(STORE_MODELS).delete(id));
}

export function buildRigPack(model, assets) {
  return { ...model, assets: assets || {} };
}

export async function importFromFiles(
  fileList,
  { modelName = "", sliceSingleImage = false, alphaThreshold = 20, minArea = 64 } = {}
) {
  const files = Array.from(fileList || []);
  if (!files.length) throw new Error("No files selected for import");

  const isPreviewPath = f => /(^|[\\/])previews[\\/]/i.test(String(f?.webkitRelativePath || f?.name || ""));
  const jsonFiles = files.filter(f => !isPreviewPath(f) && isJsonFile(f));
  const imageFiles = files.filter(f => !isPreviewPath(f) && isImageFile(f));

  // Prefer rig.json / rig-seed.json / *.rigpack.json over auxiliary JSON files
  const rigFilePriority = name => {
    const n = String(name || "").toLowerCase();
    if (n === "rig.json" || n.endsWith(".rigpack.json")) return 0;
    if (n === "rig-seed.json" || n.endsWith(".rig.json")) return 1;
    return 2;
  };
  jsonFiles.sort((a, b) => rigFilePriority(a.name) - rigFilePriority(b.name));

  let rigEntry = null;
  let cropsEntry = null;

  for (const jf of jsonFiles) {
    let parsed;
    try {
      parsed = JSON.parse((await jf.text()).replace(/^\uFEFF/, ""));
    } catch (err) {
      throw new Error(`Invalid JSON in ${jf.name}: ${err.message}`);
    }
    if (isRigJson(parsed)) {
      if (!rigEntry) rigEntry = { file: jf, data: parsed };
    } else if (parsed && typeof parsed === "object" && !cropsEntry) {
      cropsEntry = { file: jf, data: parsed };
    }
  }

  // Case A: Pre-wired Rig (`rig-seed.json` / `rig.json` / `.rigpack.json`) + companion part images
  if (rigEntry) {
    const relRoot = String(rigEntry.file.webkitRelativePath || "").split(/[\\/]/)[0] || "";
    const baseName = stripExt(rigEntry.file.name).replace(/\.rigpack$/i, "");
    const cleanBase = /^(rig|rig-seed)$/i.test(baseName) ? "" : baseName;
    const derivedName =
      modelName || rigEntry.data.meta?.name || rigEntry.data.creature || relRoot || cleanBase || "imported-model";
    const model = normalizeProject(rigEntry.data, derivedName);
    if (modelName) model.meta.name = modelName;

    const assets = {
      ...(rigEntry.data.assets && typeof rigEntry.data.assets === "object" ? rigEntry.data.assets : {}),
    };
    delete model.assets;

    const neededImgs = new Set(Object.values(model.bones).map(b => b.img).filter(Boolean));
    for (const imgFile of imageFiles) {
      const key = stripExt(imgFile.name);
      if (!key) continue;
      if (!neededImgs.size || neededImgs.has(key)) {
        assets[key] = await fileToDataUrl(imgFile);
      }
    }

    const boneCount = Object.keys(model.bones).filter(k => k !== "root").length;
    const assetCount = Object.keys(assets).length;
    const missing = [...neededImgs].filter(k => !assets[k]);
    const missNote = missing.length ? ` · missing ${missing.length} PNG(s): ${missing.slice(0, 4).join(", ")}` : "";
    return {
      mode: "project",
      name: model.meta.name,
      model,
      assets,
      note: `Loaded pre-wired rig "${model.meta.name}" from ${rigEntry.file.name} (${boneCount} bones, ${assetCount} parts${missNote})`,
    };
  }

  // Case B: crops.json + 1 sheet image
  if (cropsEntry && imageFiles.length === 1) {
    const imgFile = imageFiles[0];
    const dataUrl = await fileToDataUrl(imgFile);
    const img = await dataUrlToImage(dataUrl);
    const sliced = sliceImageByRects(img, cropsEntry.data);
    if (!sliced.length) {
      throw new Error(`No valid crop rects found in ${cropsEntry.file.name}`);
    }
    const name = modelName || stripExt(imgFile.name) || "sliced-model";
    const { parts, assets } = buildPartsAndAssets(sliced);
    const model = createModelFromParts(name, parts);
    return {
      mode: "crops",
      name: model.meta.name,
      model,
      assets,
      note: `Sliced ${parts.length} parts from "${imgFile.name}" using "${cropsEntry.file.name}"`,
    };
  }

  // Case C: Single image with auto-slicing enabled
  if (imageFiles.length === 1 && sliceSingleImage) {
    const imgFile = imageFiles[0];
    const dataUrl = await fileToDataUrl(imgFile);
    const img = await dataUrlToImage(dataUrl);
    let sliced = autoSliceSheet(img, { alphaThreshold, minArea });
    let fallback = false;
    if (!sliced.length) {
      fallback = true;
      sliced = [
        {
          name: stripExt(imgFile.name) || "part_1",
          dataUrl,
          w: img.naturalWidth || img.width,
          h: img.naturalHeight || img.height,
        },
      ];
    }
    const name = modelName || stripExt(imgFile.name) || "sheet-model";
    const { parts, assets } = buildPartsAndAssets(sliced);
    const model = createModelFromParts(name, parts);
    return {
      mode: "sheet",
      name: model.meta.name,
      model,
      assets,
      note: fallback
        ? `No alpha islands found in "${imgFile.name}"; imported full image as 1 part`
        : `Auto-sliced "${imgFile.name}" into ${parts.length} parts`,
    };
  }

  // Case D: One or more separate part images
  if (imageFiles.length > 0) {
    const items = [];
    for (const imgFile of imageFiles) {
      const dataUrl = await fileToDataUrl(imgFile);
      const img = await dataUrlToImage(dataUrl);
      items.push({
        name: stripExt(imgFile.name),
        dataUrl,
        w: img.naturalWidth || img.width,
        h: img.naturalHeight || img.height,
      });
    }
    const name =
      modelName || (imageFiles.length === 1 ? stripExt(imageFiles[0].name) : "uploaded-model");
    const { parts, assets } = buildPartsAndAssets(items);
    const model = createModelFromParts(name, parts);
    return {
      mode: "parts",
      name: model.meta.name,
      model,
      assets,
      note: `Created model "${model.meta.name}" from ${parts.length} image part${parts.length === 1 ? "" : "s"}`,
    };
  }

  throw new Error("No supported rig JSON or image files found");
}

export async function openLocalFolder() {
  if (typeof window === "undefined" || typeof window.showDirectoryPicker !== "function") {
    throw new Error(
      "File System Access API (showDirectoryPicker) is not supported in this browser. Use Chromium/Edge or import files instead."
    );
  }

  const dirHandle = await window.showDirectoryPicker();
  const collected = [];

  for await (const entry of dirHandle.values()) {
    if (entry.kind === "file") {
      const file = await entry.getFile();
      if (isJsonFile(file) || isImageFile(file)) collected.push(file);
    } else if (entry.kind === "directory" && entry.name.toLowerCase() === "parts") {
      for await (const sub of entry.values()) {
        if (sub.kind === "file") {
          const file = await sub.getFile();
          if (isJsonFile(file) || isImageFile(file)) collected.push(file);
        }
      }
    }
  }

  const imported = await importFromFiles(collected, { modelName: dirHandle.name });
  return { dirHandle, ...imported };
}

export async function saveLocalFolder(dirHandle, model, assets) {
  if (!dirHandle || typeof dirHandle.getFileHandle !== "function") {
    throw new Error("Valid directory handle is required to save locally");
  }

  const cleanModel = model && typeof model === "object" ? { ...model } : {};
  delete cleanModel.assets;

  const rigHandle = await dirHandle.getFileHandle("rig.json", { create: true });
  const rigWriter = await rigHandle.createWritable();
  await rigWriter.write(JSON.stringify(cleanModel, null, 2));
  await rigWriter.close();

  const assetEntries = Object.entries(assets || {}).filter(
    ([, val]) => typeof val === "string" && val.startsWith("data:")
  );
  if (assetEntries.length) {
    const partsDir = await dirHandle.getDirectoryHandle("parts", { create: true });
    for (const [key, dataUrl] of assetEntries) {
      const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, "_");
      if (!safeKey) continue;
      const blob = dataUrlToBlob(dataUrl);
      const mimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+);/i.exec(dataUrl);
      const mime = (mimeMatch ? mimeMatch[1] : blob.type || "").toLowerCase();
      const ext = mime === "image/webp" ? ".webp" : (mime === "image/jpeg" ? ".jpg" : ".png");
      const imgHandle = await partsDir.getFileHandle(`${safeKey}${ext}`, { create: true });
      const imgWriter = await imgHandle.createWritable();
      await imgWriter.write(blob);
      await imgWriter.close();
    }
  }
}
