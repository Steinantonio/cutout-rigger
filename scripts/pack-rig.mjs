#!/usr/bin/env node
// Pack a creature folder (rig-seed.json / rig.json + parts/*.png) into a single uploadable .rigpack.json
// Usage:
//   node scripts/pack-rig.mjs <creatureFolder> [outFile]
//   node scripts/pack-rig.mjs --all <sheetsDir> [outDir]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeProject } from "../src/core/schema.js";

const MIME_BY_EXT = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export function packCreatureFolder(folderPath, outFilePath) {
  const folder = path.resolve(folderPath);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    throw new Error(`Creature folder not found: ${folder}`);
  }
  const rigPath = ["rig.json", "rig-seed.json"]
    .map(f => path.join(folder, f))
    .find(p => fs.existsSync(p));
  if (!rigPath) throw new Error(`No rig.json or rig-seed.json found in ${folder}`);

  const raw = JSON.parse(fs.readFileSync(rigPath, "utf8").replace(/^\uFEFF/, ""));
  const folderName = path.basename(folder);
  const model = normalizeProject(raw, raw.creature || folderName);
  const assets = { ...(model.assets && typeof model.assets === "object" ? model.assets : {}) };
  delete model.assets;

  const partsDir = fs.existsSync(path.join(folder, "parts")) ? path.join(folder, "parts") : folder;
  const needed = new Set(Object.values(model.bones).map(b => b.img).filter(Boolean));
  const missing = [];

  for (const imgKey of needed) {
    const candidates = [".png", ".webp", ".jpg", ".jpeg"].map(ext => path.join(partsDir, `${imgKey}${ext}`));
    const found = candidates.find(p => fs.existsSync(p));
    if (!found) {
      if (!assets[imgKey]) missing.push(imgKey);
      continue;
    }
    const ext = path.extname(found).toLowerCase();
    const mime = MIME_BY_EXT[ext] || "image/png";
    const b64 = fs.readFileSync(found).toString("base64");
    assets[imgKey] = `data:${mime};base64,${b64}`;
  }

  const pack = { ...model, assets };
  const safeName = String(model.meta.name || "model").replace(/[^a-zA-Z0-9._-]/g, "_") || "model";
  const dest = outFilePath || path.join(folder, `${safeName}.rigpack.json`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(pack));
  const sizeMB = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  return {
    name: model.meta.name,
    dest,
    bones: Object.keys(model.bones).length - 1,
    parts: Object.keys(assets).length,
    missing,
    sizeMB,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--all" && args[1]) {
      const root = path.resolve(args[1]);
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw new Error(`Sheets directory not found: ${root}`);
      }
      const outDir = path.resolve(args[2] || path.join(root, "_rigpacks"));
      const dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory());
      let count = 0;
      for (const d of dirs) {
        const full = path.join(root, d.name);
        if (!fs.existsSync(path.join(full, "rig-seed.json")) && !fs.existsSync(path.join(full, "rig.json"))) continue;
        const safeDir = d.name.replace(/[^a-zA-Z0-9._-]/g, "_") || "model";
        const res = packCreatureFolder(full, path.join(outDir, `${safeDir}.rigpack.json`));
        count++;
        console.log(
          `✔ ${path.basename(res.dest)} — ${res.bones} bones, ${res.parts} parts, ${res.sizeMB} MB` +
            (res.missing.length ? ` (missing: ${res.missing.join(", ")})` : "")
        );
      }
      console.log(`Packed ${count} rigpack(s) into ${outDir}`);
    } else if (args[0]) {
      const res = packCreatureFolder(args[0], args[1]);
      console.log(`✔ ${res.dest} — ${res.bones} bones, ${res.parts} parts, ${res.sizeMB} MB`);
    } else {
      console.log("Usage:\n  node scripts/pack-rig.mjs <creatureFolder> [outFile]\n  node scripts/pack-rig.mjs --all <sheetsDir> [outDir]");
    }
  } catch (err) {
    console.error("Error:", err.message);
    process.exit(1);
  }
}
