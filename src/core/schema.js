// Agnostic project schema (v3), rig-v2 compatibility importer, and starter puppet generator

import { clone } from "./math.js";

export const SCHEMA_VERSION = 3;
export const CH = ["r", "x", "y", "s"];

export function inferGroups(bones) {
  const names = Object.keys(bones).filter(n => bones[n].img);
  if (!names.length) return [];
  const buckets = [
    ["head", /^(head|skull|helmet|hat|face|neck)/i],
    ["torso", /^(torso|body|chest|rib|pelvis|hip|waist)/i],
    ["arm L", /(arm|hand|sleeve|shoulder|pauldron).*L$/i],
    ["arm R", /(arm|hand|sleeve|shoulder|pauldron).*R$/i],
    ["leg L", /(leg|femur|thigh|shin|calf|foot|boot|knee).*L$/i],
    ["leg R", /(leg|femur|thigh|shin|calf|foot|boot|knee).*R$/i],
    ["weapons", /^(sword|shield|axe|spear|staff|bow|gun|weapon|blade|dagger)/i],
  ];
  const used = new Set();
  const groups = [];
  for (const [label, rx] of buckets) {
    const list = names.filter(n => !used.has(n) && rx.test(n));
    if (list.length) {
      list.forEach(n => used.add(n));
      groups.push({ name: label, bones: list });
    }
  }
  const rest = names.filter(n => !used.has(n));
  if (rest.length) {
    if (groups.length) groups.push({ name: "other", bones: rest });
    else rest.forEach(n => groups.push({ name: n, bones: [n] }));
  }
  return groups;
}

export function inferSwapPairs(bones) {
  const names = Object.keys(bones);
  const pairs = [];
  for (const n of names) {
    if (n.endsWith("L")) {
      const r = n.slice(0, -1) + "R";
      if (bones[r]) pairs.push([n, r]);
    }
  }
  return pairs;
}

export function inferFloorBones(bones) {
  const names = Object.keys(bones).filter(n => bones[n].img);
  const feet = names.filter(n => /(foot|boot|shin|leg|hoof|paw)/i.test(n));
  return feet.length ? feet : names;
}

export function normalizeProject(raw, fallbackName = "untitled-model") {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid project JSON");
  }
  const src = clone(raw);
  const bones = src.bones || (src.rig && src.rig.bones);
  if (!bones || typeof bones !== "object") {
    throw new Error("Project must contain bones (or rig.bones)");
  }
  if (!bones.root) {
    bones.root = { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 };
  }
  const numOr = (v, def) => (v !== null && v !== "" && Number.isFinite(+v) ? +v : def);
  for (const name of Object.keys(bones)) {
    let b = bones[name];
    if (!b || typeof b !== "object") b = bones[name] = {};
    b.parent = name === "root" ? null : (b.parent === undefined ? "root" : b.parent);
    b.img = b.img ?? null;
    b.pivot = Array.isArray(b.pivot) && b.pivot.length === 2
      ? [numOr(b.pivot[0], 0), numOr(b.pivot[1], 0)]
      : [0, 0];
    b.pos = Array.isArray(b.pos) && b.pos.length === 2
      ? [numOr(b.pos[0], 0), numOr(b.pos[1], 0)]
      : [0, 0];
    b.rest = {
      r: b.rest ? numOr(b.rest.r, 0) : 0,
      s: b.rest && numOr(b.rest.s, 0) > 0 ? numOr(b.rest.s, 1) : 1,
    };
    b.z = numOr(b.z, 1);
    if (b.flip) b.flip = true; else delete b.flip;
  }

  let anims = src.anims && typeof src.anims === "object" && !Array.isArray(src.anims) ? src.anims : {};
  for (const an of Object.keys(anims)) {
    if (!anims[an] || typeof anims[an] !== "object") delete anims[an];
  }
  if (!Object.keys(anims).length) {
    anims = {
      idle: { dur: 1.6, loop: true, keys: [{ u: 0, p: {} }, { u: 1, ease: "inOutSine", p: {} }] },
    };
  }
  for (const an of Object.keys(anims)) {
    const A = anims[an];
    A.dur = Number.isFinite(+A.dur) && +A.dur > 0.05 ? +A.dur : 1.0;
    A.loop = !!A.loop;
    if (!A.physics) {
      if (!Array.isArray(A.keys) || A.keys.length < 2) {
        A.keys = [{ u: 0, p: {} }, { u: 1, ease: "linear", p: {} }];
      }
      A.keys = A.keys.map(k => (k && typeof k === "object" ? k : { u: 0, p: {} }));
      A.keys.forEach(k => {
        k.u = Number.isFinite(+k.u) ? Math.min(1, Math.max(0, +k.u)) : 0;
        k.p = k.p && typeof k.p === "object" ? k.p : {};
      });
      A.keys.sort((a, b) => a.u - b.u);
      A.keys[0].u = 0;
      A.keys[A.keys.length - 1].u = 1;
    }
  }

  const metaIn = src.meta || {};
  const frameIn = src.frame || {};
  const animNames = Object.keys(anims);
  const defaultFrames = animNames.slice(0, 5).map(a => [a, anims[a].loop ? 0 : anims[a].dur]);
  const meta = {
    name: String(metaIn.name || src.creature || fallbackName).trim() || "untitled-model",
    floorBones: Array.isArray(metaIn.floorBones) && metaIn.floorBones.length
      ? metaIn.floorBones.filter(n => bones[n])
      : inferFloorBones(bones),
    floorPad: Number.isFinite(+metaIn.floorPad) ? +metaIn.floorPad : 4,
    swapPairs: Array.isArray(metaIn.swapPairs) ? metaIn.swapPairs : inferSwapPairs(bones),
    export: {
      size: metaIn.export?.size || frameIn.size || 1024,
      groundY: metaIn.export?.groundY || frameIn.groundY || 975,
      figureH: metaIn.export?.figureH || frameIn.figureH || 560,
      frames: Array.isArray(metaIn.export?.frames) && metaIn.export.frames.length
        ? metaIn.export.frames
        : defaultFrames,
    },
  };

  const groups = Array.isArray(src.groups) && src.groups.length
    ? src.groups
    : inferGroups(bones);

  const out = { version: SCHEMA_VERSION, meta, bones, groups, anims };
  if (src.assets && typeof src.assets === "object") {
    out.assets = src.assets;
  }
  return out;
}

export function createModelFromParts(modelName, partsList) {
  const bones = {
    root: { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 },
  };
  const cols = Math.max(1, Math.ceil(Math.sqrt(partsList.length)));
  const cellW = Math.max(180, ...partsList.map(p => (p.w || 160) + 36));
  const cellH = Math.max(180, ...partsList.map(p => (p.h || 160) + 36));

  const usedNames = new Set(["root"]);
  partsList.forEach((part, idx) => {
    let base = String(part.name || `part_${idx + 1}`).replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!base) base = `part_${idx + 1}`;
    let name = base;
    let c = 2;
    while (usedNames.has(name)) name = `${base}_${c++}`;
    usedNames.add(name);

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = Math.round((col - (cols - 1) / 2) * cellW);
    const y = Math.round((row - Math.floor((partsList.length - 1) / cols) / 2) * cellH);
    const w = part.w || 160;
    const h = part.h || 160;

    bones[name] = {
      parent: "root",
      img: part.imgKey || name,
      pivot: [Math.round(w / 2), Math.round(h / 2)],
      pos: [x, y],
      rest: { r: 0, s: 1 },
      z: idx + 1,
    };
  });

  return normalizeProject({
    version: SCHEMA_VERSION,
    meta: { name: modelName || "uploaded-model" },
    bones,
    anims: {
      idle: { dur: 1.6, loop: true, keys: [{ u: 0, p: {} }, { u: 0.5, ease: "inOutSine", p: {} }, { u: 1, ease: "inOutSine", p: {} }] },
      pose: { dur: 0.6, loop: false, keys: [{ u: 0, p: {} }, { u: 1, ease: "outCubic", p: {} }] },
      scatter: { dur: 2.4, loop: false, physics: true },
    },
  }, modelName);
}

// Built-in lightweight procedural starter puppet (zero external files needed on first launch)
export function createStarterProject() {
  const model = normalizeProject({
    version: SCHEMA_VERSION,
    meta: {
      name: "starter-dummy",
      floorBones: ["shinL", "shinR"],
      floorPad: 2,
      swapPairs: [["femurL", "femurR"], ["shinL", "shinR"], ["upperArmL", "upperArmR"], ["forearmL", "forearmR"]],
    },
    bones: {
      root:      { parent: null,        img: null,        pivot: [0, 0],    pos: [0, 0],     rest: { r: 0, s: 1 }, z: 0 },
      pelvis:    { parent: "root",      img: "pelvis",    pivot: [60, 42],  pos: [0, 0],     rest: { r: 0, s: 1 }, z: 5 },
      torso:     { parent: "pelvis",    img: "torso",     pivot: [70, 142], pos: [60, 26],   rest: { r: 0, s: 1 }, z: 6 },
      head:      { parent: "torso",     img: "head",      pivot: [54, 98],  pos: [70, 22],   rest: { r: 0, s: 1 }, z: 7 },
      upperArmL: { parent: "torso",     img: "upperArm",  pivot: [24, 22],  pos: [112, 42],  rest: { r: -14, s: 1 }, z: 3 },
      forearmL:  { parent: "upperArmL", img: "forearm",   pivot: [20, 18],  pos: [24, 102],  rest: { r: -18, s: 1 }, z: 2 },
      upperArmR: { parent: "torso",     img: "upperArm",  pivot: [24, 22],  pos: [28, 42],   rest: { r: 14, s: 1 },  z: 9 },
      forearmR:  { parent: "upperArmR", img: "forearm",   pivot: [20, 18],  pos: [24, 102],  rest: { r: -28, s: 1 }, z: 10 },
      blade:     { parent: "forearmR",  img: "blade",     pivot: [22, 130], pos: [20, 104],  rest: { r: -95, s: 1 }, z: 11 },
      femurL:    { parent: "pelvis",    img: "femur",     pivot: [26, 22],  pos: [86, 54],   rest: { r: -5, s: 1 },  z: 4 },
      shinL:     { parent: "femurL",    img: "shin",      pivot: [24, 18],  pos: [26, 114],  rest: { r: 5, s: 1 },   z: 3.5 },
      femurR:    { parent: "pelvis",    img: "femur",     pivot: [26, 22],  pos: [34, 54],   rest: { r: 5, s: 1 },   z: 8 },
      shinR:     { parent: "femurR",    img: "shin",      pivot: [24, 18],  pos: [26, 114],  rest: { r: -5, s: 1 },  z: 7.5 },
    },
    anims: {
      idle: {
        dur: 2.0, loop: true, keys: [
          { u: 0, p: {} },
          { u: 0.5, ease: "inOutSine", p: { root: { y: 6 }, torso: { r: 2 }, head: { r: -4 }, upperArmR: { r: -5 }, forearmR: { r: -6 }, upperArmL: { r: 4 } } },
          { u: 1, ease: "inOutSine", p: {} },
        ],
      },
      walk: {
        dur: 1.0, loop: true, keys: [
          { u: 0, p: { root: { y: -5 }, torso: { r: -3 }, femurR: { r: 26 }, shinR: { r: -42 }, femurL: { r: -22 }, shinL: { r: 16 }, upperArmR: { r: -16 }, upperArmL: { r: 20 } } },
          { u: 0.25, ease: "inOutSine", p: { root: { y: 8 }, femurR: { r: 4 }, shinR: { r: -6 }, femurL: { r: -4 }, shinL: { r: 6 } } },
          { u: 0.5, ease: "inOutSine", p: { root: { y: -5 }, torso: { r: 3 }, femurL: { r: 26 }, shinL: { r: -42 }, femurR: { r: -22 }, shinR: { r: 16 }, upperArmR: { r: 20 }, upperArmL: { r: -16 } } },
          { u: 0.75, ease: "inOutSine", p: { root: { y: 8 }, femurR: { r: 4 }, shinR: { r: -6 }, femurL: { r: -4 }, shinL: { r: 6 } } },
          { u: 1, ease: "inOutSine", p: { root: { y: -5 }, torso: { r: -3 }, femurR: { r: 26 }, shinR: { r: -42 }, femurL: { r: -22 }, shinL: { r: 16 }, upperArmR: { r: -16 }, upperArmL: { r: 20 } } },
        ],
      },
      strike: {
        dur: 0.85, loop: false, keys: [
          { u: 0, p: {} },
          { u: 0.35, ease: "outCubic", p: { root: { x: -12, y: 8 }, torso: { r: -12 }, upperArmR: { r: 118 }, forearmR: { r: -25 }, blade: { r: -30 } } },
          { u: 0.55, ease: "inQuad", p: { root: { x: 24, y: 14 }, torso: { r: 14 }, upperArmR: { r: -42 }, forearmR: { r: -35 }, blade: { r: -55 } } },
          { u: 1, ease: "inOutCubic", p: {} },
        ],
      },
      dead: { dur: 2.4, loop: false, physics: true },
    },
  }, "starter-dummy");
  return model;
}

// Draws clean procedural PNG dataURLs for the starter dummy (browser only)
export function renderStarterAssets() {
  const make = (w, h, fn) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const x = c.getContext("2d");
    fn(x, w, h);
    return c.toDataURL("image/png");
  };
  const pill = (x, cx, cy, w, h, fill, stroke = "#1e1a24") => {
    const r = Math.min(w, h) / 2;
    x.fillStyle = fill;
    x.strokeStyle = stroke;
    x.lineWidth = 4;
    x.beginPath();
    x.roundRect(cx - w / 2, cy - h / 2, w, h, r);
    x.fill();
    x.stroke();
  };
  const joint = (x, cx, cy, r = 9) => {
    x.fillStyle = "#e5c17b";
    x.strokeStyle = "#1e1a24";
    x.lineWidth = 3;
    x.beginPath();
    x.arc(cx, cy, r, 0, Math.PI * 2);
    x.fill();
    x.stroke();
  };

  return {
    pelvis: make(120, 84, x => { pill(x, 60, 42, 92, 54, "#665c78"); joint(x, 60, 42, 8); }),
    torso: make(140, 164, x => {
      pill(x, 70, 86, 108, 134, "#85779c");
      x.fillStyle = "#a596bd";
      x.fillRect(36, 48, 68, 16);
      x.fillRect(42, 74, 56, 14);
      joint(x, 70, 142, 9);
    }),
    head: make(108, 114, x => {
      pill(x, 54, 56, 82, 86, "#d7cfe2");
      x.fillStyle = "#241d2e";
      x.fillRect(26, 44, 16, 14);
      x.fillRect(58, 44, 16, 14);
      x.fillStyle = "#ffae42";
      x.fillRect(30, 48, 8, 6);
      x.fillRect(62, 48, 8, 6);
    }),
    upperArm: make(48, 124, x => { pill(x, 24, 62, 34, 108, "#9c8eb5"); joint(x, 24, 22, 8); }),
    forearm: make(42, 122, x => { pill(x, 21, 61, 28, 106, "#b5a8cc"); joint(x, 20, 18, 7); }),
    femur: make(52, 136, x => { pill(x, 26, 68, 38, 120, "#75688c"); joint(x, 26, 22, 8); }),
    shin: make(48, 142, x => {
      pill(x, 24, 66, 30, 110, "#9183a8");
      pill(x, 20, 124, 42, 22, "#4f465e");
      joint(x, 24, 18, 7);
    }),
    blade: make(44, 174, x => {
      x.fillStyle = "#c9d6e8";
      x.strokeStyle = "#1e1a24";
      x.lineWidth = 4;
      x.beginPath();
      x.moveTo(22, 8);
      x.lineTo(34, 122);
      x.lineTo(10, 122);
      x.closePath();
      x.fill();
      x.stroke();
      pill(x, 22, 126, 38, 14, "#d49b4b");
      pill(x, 22, 148, 14, 34, "#5d4332");
    }),
  };
}
