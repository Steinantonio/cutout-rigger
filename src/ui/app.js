// Main application controller — ties core math/pose, IO/upload/library, stage, timeline, and authoring UI

import { ID, T, R, S, mul, clone, nearEquiv, boneWorldTRS, localChannelsFromWorld, EASE_NAMES } from "../core/math.js";
import {
  CH,
  normalizeProject,
  createStarterProject,
  renderStarterAssets,
  inferGroups,
} from "../core/schema.js";
import {
  chan,
  isSep,
  isHiddenKey,
  imageBones,
  childrenOf,
  isDescendant,
  worldMatrices,
  computeRestMetrics,
  keyPose,
  samplePose,
  getPose,
  neighbourR,
  spinsOf,
  calibrateBoneFromGripTip,
} from "../core/pose.js";
import { fileToDataUrl, dataUrlToImage, loadAssetsMap } from "../io/slicer.js";
import {
  listModels,
  getModelRecord,
  saveModelRecord,
  deleteModelRecord,
  buildRigPack,
  importFromFiles,
  openLocalFolder,
  saveLocalFolder,
} from "../io/storage.js";
import { createStage } from "./stage.js";
import { createTimeline } from "./timeline.js";
import { AI_PRESETS, runLocalAiAssist } from "../io/ai-assist.js";
import { computeFloorPinDeltaY } from "../core/ik.js";
import { buildRuntimeJson, buildDragonBonesJson, renderSpritesheet } from "../io/exporters.js";

const $ = id => document.getElementById(id);

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
const state = {
  recordId: null,
  dirHandle: null,
  model: createStarterProject(),
  assets: {},
  imgs: {},
  imgSizes: {},
  restW: null,
  restBounds: null,
  floor: 0,
  curAnim: "idle",
  t: 0,
  speed: 1,
  paused: false,
  edit: false,
  showPivots: false,
  onion: false,
  spread: 0,
  isolate: false,
  ik: false,
  ikFlip: false,
  previewFps: 0,
  scaleRef: false,
  dopeSheet: false,
  tool: "rotate",
  hiddenView: new Set(),
  blendFrom: null,
  blendT: 1,
  dirty: true,
};

let lastFrame = performance.now();
let CLIP = null;
let BCLIP = null;
let saveTimer = 0;
let saveDirty = false;
let restTimer = 0;

const UNDO = [];
const REDO = [];
let lastTag = "";
let lastMark = 0;

let rafId = 0;

function scheduleFrame() {
  if (!rafId) {
    lastFrame = performance.now();
    rafId = requestAnimationFrame(frame);
  }
}

function needDraw() {
  state.dirty = true;
  scheduleFrame();
}

function status(msg) {
  $("status").textContent = msg;
}

// ---------------------------------------------------------------------------
// Helpers & Pose / Rig Accessors
// ---------------------------------------------------------------------------
const kKey = $("kKey");
const kBone = $("kBone");
const kEase = $("kEase");
const kScrub = $("kScrub");
const kU = $("kU");
const kHide = $("kHide");
const editEl = $("edit");
const jsonEl = $("json");
const exportDetails = $("exportDetails");

EASE_NAMES.forEach(n => kEase.add(new Option(n, n)));

const animNames = () => Object.keys(state.model.anims);
const selBone = () => kBone.value;
const selKey = () => {
  const A = state.model.anims[state.curAnim];
  return A && A.keys && kKey.selectedIndex >= 0 ? A.keys[kKey.selectedIndex] || null : null;
};
const curU = () => {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.dur) return 0;
  const u = state.t / A.dur;
  return A.loop ? ((u % 1) + 1) % 1 : Math.min(Math.max(u, 0), 1);
};
const keyT = k => {
  const A = state.model.anims[state.curAnim];
  return A.loop && k.u >= 1 ? A.dur - 1e-4 : k.u * A.dur;
};

function recomputeRest() {
  const m = computeRestMetrics(state.model, state.imgSizes);
  state.restW = m.restW;
  state.restBounds = m.restBounds;
  state.floor = m.floor;
  needDraw();
}

function recomputeRestSoon() {
  clearTimeout(restTimer);
  restTimer = setTimeout(recomputeRest, 220);
}

// ---------------------------------------------------------------------------
// Undo / Redo (snapshot model JSON — assets stay immutable in memory)
// ---------------------------------------------------------------------------
const snap = () => JSON.stringify(state.model);

function mark(tag) {
  const now = performance.now();
  if (tag !== lastTag || now - lastMark > 700) {
    UNDO.push(snap());
    if (UNDO.length > 200) UNDO.shift();
    REDO.length = 0;
  }
  lastTag = tag;
  lastMark = now;
}

function restore(s) {
  state.model = normalizeProject(JSON.parse(s), state.model.meta.name);
  if (!state.model.anims[state.curAnim]) state.curAnim = animNames()[0];
  recomputeRest();
  rebuildModelUI(true);
  scheduleSave(true);
  const k = selKey();
  if (k) state.t = keyT(k);
  needDraw();
}

function undo() {
  if (!UNDO.length) return status("nothing to undo");
  REDO.push(snap());
  restore(UNDO.pop());
  lastTag = "";
  status(`undo (${UNDO.length} left)`);
}

function redo() {
  if (!REDO.length) return status("nothing to redo");
  UNDO.push(snap());
  restore(REDO.pop());
  lastTag = "";
  status("redo");
}

// ---------------------------------------------------------------------------
// Persistence (IndexedDB + optional opened folder + lazy JSON textarea)
// ---------------------------------------------------------------------------
async function flushSave(updateTextarea = false, writeFolder = false) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  saveDirty = false;
  if (updateTextarea || exportDetails.open) {
    jsonEl.value = JSON.stringify(state.model, null, 2);
  }
  try {
    const rec = await saveModelRecord({
      id: state.recordId,
      name: state.model.meta.name,
      model: state.model,
      assets: state.assets,
    });
    state.recordId = rec.id;
    await refreshLibrarySelect();
  } catch (e) {
    // IndexedDB unavailable in private/sandboxed contexts; ignore quietly
  }
  if (writeFolder && state.dirHandle) {
    try {
      await saveLocalFolder(state.dirHandle, state.model, inlineAssetsForPack());
      status(`saved to folder "${state.dirHandle.name}/rig.json"`);
    } catch (e) {
      status("folder save failed: " + e.message);
    }
  }
}

function scheduleSave(immediate = false) {
  if (immediate) return flushSave(false, false);
  saveDirty = true;
  if (!saveTimer) saveTimer = setTimeout(() => flushSave(false, false), 350);
}

exportDetails.ontoggle = () => {
  if (exportDetails.open) jsonEl.value = JSON.stringify(state.model, null, 2);
};
addEventListener("beforeunload", () => {
  if (saveDirty) flushSave(false, false);
});

async function refreshLibrarySelect() {
  const sel = $("modelSelect");
  try {
    const list = await listModels();
    sel.innerHTML = "";
    if (!list.length) {
      sel.add(new Option(state.model.meta.name + " (unsaved)", ""));
      return;
    }
    for (const item of list) {
      sel.add(new Option(`${item.name} (${item.boneCount}b · ${item.animCount}a)`, item.id));
    }
    if (state.recordId) sel.value = state.recordId;
  } catch {
    sel.innerHTML = "";
    sel.add(new Option(state.model.meta.name, ""));
  }
}

async function activateModel({ id = null, model, assets, dirHandle = null, saveToDb = false }) {
  clearExportBox();
  state.recordId = id;
  state.dirHandle = dirHandle;
  state.model = normalizeProject(model, model?.meta?.name || "model");
  state.assets = assets || {};
  state.hiddenView.clear();
  state.spread = 0;
  $("spread").value = 0;
  $("spreadv").textContent = "0%";
  UNDO.length = 0;
  REDO.length = 0;

  const decoded = await loadAssetsMap(state.assets);
  state.imgs = decoded.imgs;
  state.imgSizes = decoded.imgSizes;
  stage.clearAlphaCache();

  state.curAnim = animNames()[0] || "idle";
  state.t = 0;
  state.paused = false;
  state.blendFrom = null;
  state.blendT = 1;

  recomputeRest();
  stage.zoomFit();
  rebuildModelUI(false);

  if (saveToDb) {
    await flushSave(exportDetails.open, false);
  } else {
    await refreshLibrarySelect();
  }
  updateModelMeta();
  needDraw();
}

function updateModelMeta() {
  const bones = Object.keys(state.model.bones).filter(k => k !== "root").length;
  const imgs = Object.keys(state.imgs).length;
  const folder = state.dirHandle ? ` · folder: ${state.dirHandle.name}` : "";
  $("modelMeta").textContent = `${state.model.meta.name} — ${bones} bones, ${imgs} imgs${folder}`;
}

// ---------------------------------------------------------------------------
// Stage & Timeline Controllers
// ---------------------------------------------------------------------------
function setCh(k, b, c, v) {
  const o = (k.p[b] = k.p[b] || {});
  const def = c === "s" ? 1 : 0;
  if (Math.abs(v - def) < 1e-6) delete o[c];
  else o[c] = +(+v).toFixed(c === "s" ? 3 : 2);
  if (!Object.keys(o).length) delete k.p[b];
  loopSync(k);
}

function loopSync(k) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.loop || !$("kLoopSync").checked || !A.keys) return;
  const K = A.keys;
  const first = K[0];
  const lastK = K[K.length - 1];
  if (k === first) lastK.p = clone(first.p);
  else if (k === lastK) first.p = clone(lastK.p);
}

let resumeAfterDrag = false;
let dragClipSnap = null;

function nearestKeyIndex(A, u) {
  let best = 0;
  let bestD = Infinity;
  A.keys.forEach((q, idx) => {
    const d = Math.abs(q.u - u);
    if (d < bestD) { bestD = d; best = idx; }
  });
  return best;
}

function editKey({ forDrag = false } = {}) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) {
    status("physics clip: no keyframes to edit");
    return null;
  }
  const wasPlaying = !state.paused;
  const liveOn = wasPlaying && $("kLiveEdit")?.checked;
  const clipOff = !!$("kClipOffset")?.checked;

  if (state.edit) {
    state.edit = editEl.checked = false;
    status("left edit mode to pose animation");
  }
  if (!selKey()) {
    const u = curU();
    if (liveOn) {
      // While playing: never spam random mid-clip keys — pick the nearest key cleanly
      kKey.selectedIndex = nearestKeyIndex(A, u);
      syncKeyFields();
    } else {
      const near = A.keys.findIndex(q => Math.abs(q.u - u) < 0.006);
      if (near >= 0) selectKey(near);
      else if ($("kAuto").checked) {
        addKeyAt(+u.toFixed(3));
        status(`auto-key added at t=${(u * A.dur).toFixed(2)}s`);
      } else {
        status("select a keyframe first (or enable auto-key)");
        return null;
      }
    }
  }
  const k = selKey();
  if (liveOn) {
    // Hold-on-drag for single-key canvas drag so limb stays glued 1:1 under cursor, then auto-resume on release!
    if (forDrag && !clipOff) {
      resumeAfterDrag = true;
      state.paused = true;
      state.blendT = 1;
      state.t = keyT(k);
    }
  } else if (!wasPlaying) {
    state.paused = true;
    state.blendT = 1;
    state.t = keyT(k);
  } else {
    // Live edit checkbox is OFF while playing -> pause at key
    state.paused = true;
    state.blendT = 1;
    state.t = keyT(k);
  }
  return k;
}

const stage = createStage({
  cv: $("cv"),
  cvWrap: $("cvWrap"),
  getState: () => ({
    model: state.model,
    imgs: state.imgs,
    imgSizes: state.imgSizes,
    restW: state.restW,
    restBounds: state.restBounds,
    floor: state.floor,
    curAnim: state.curAnim,
    t: state.t,
    paused: state.paused,
    edit: state.edit,
    showPivots: state.showPivots,
    onion: state.onion,
    spread: state.spread,
    isolate: state.isolate,
    ik: state.ik,
    ikFlip: state.ikFlip,
    previewFps: state.previewFps,
    scaleRef: state.scaleRef,
    tool: state.tool,
    selBone: selBone(),
    selKey: kKey.selectedIndex,
    hiddenView: state.hiddenView,
    blendFrom: state.blendFrom,
    blendT: state.blendT,
  }),
  callbacks: {
    onZoomChange(z) {
      $("zoomv2").textContent = Math.round(z * 100) + "%";
    },
    onSelectBone(boneName) {
      if (kBone.value !== boneName) {
        kBone.value = boneName;
        syncKeyFields();
      }
      needDraw();
    },
    onStartPoseDrag(boneName) {
      mark("drag" + boneName + Math.random());
      resumeAfterDrag = false;
      dragClipSnap = null;
      const k = editKey({ forDrag: true });
      if (k && $("kClipOffset")?.checked) {
        const A = state.model.anims[state.curAnim];
        if (A && A.keys) {
          dragClipSnap = {
            bone: boneName,
            baseKey: k,
            baseVals: Object.fromEntries(CH.map(c => [c, chan(k.p, boneName, c)])),
            perKey: A.keys.map(q => ({
              k: q,
              vals: Object.fromEntries(CH.map(c => [c, chan(q.p, boneName, c)])),
            })),
          };
        }
      }
      syncKeyFields();
      return k;
    },
    onPoseChange(k) {
      if (dragClipSnap && dragClipSnap.baseKey === k) {
        const b = dragClipSnap.bone;
        const dx = chan(k.p, b, "x") - dragClipSnap.baseVals.x;
        const dy = chan(k.p, b, "y") - dragClipSnap.baseVals.y;
        const dr = chan(k.p, b, "r") - dragClipSnap.baseVals.r;
        const sRatio = chan(k.p, b, "s") / (dragClipSnap.baseVals.s || 1);
        for (const item of dragClipSnap.perKey) {
          if (item.k === k) continue;
          if (Math.abs(dx) > 1e-4) setCh(item.k, b, "x", item.vals.x + dx);
          if (Math.abs(dy) > 1e-4) setCh(item.k, b, "y", item.vals.y + dy);
          if (Math.abs(dr) > 1e-4) setCh(item.k, b, "r", item.vals.r + dr);
          if (Math.abs(sRatio - 1) > 1e-4) setCh(item.k, b, "s", Math.max(0.1, item.vals.s * sRatio));
        }
      } else {
        loopSync(k);
      }
      scheduleSave();
      refreshKeyLabel(kKey.selectedIndex);
      syncKeyFields();
      needDraw();
    },
    onStartEditDrag(boneName) {
      mark("editRig" + boneName + Math.random());
    },
    onEditRigChange() {
      scheduleSave();
      needDraw();
    },
    onDragEnd(wasPose, started) {
      const shouldResume = resumeAfterDrag;
      resumeAfterDrag = false;
      dragClipSnap = null;
      if (started) {
        scheduleSave(true);
        if (wasPose) syncEditor(true);
        else recomputeRestSoon();
      }
      if (shouldResume) {
        state.paused = false;
        needDraw();
      }
    },
    onCalibrateDone(boneName, gripLocal, tipLocal) {
      const b = state.model.bones[boneName];
      if (!b) return;
      mark("calib_" + boneName + "_" + Math.random());
      const Wrest = worldMatrices(state.model, {});
      const Wp = b.parent && Wrest[b.parent] ? Wrest[b.parent] : ID;
      const res = calibrateBoneFromGripTip(b, Wp, gripLocal, tipLocal, b.calibRef || null);
      if (!res) return status("calibration cancelled: grip and tip were too close");
      b.pivot = res.pivot;
      b.rest.r = res.restR;
      b.rest.s = res.restS;
      b.calibRef = { worldAng: res.worldAng, worldLen: res.worldLen };
      syncActiveVariantFromBone(b);
      recomputeRest();
      scheduleSave(true);
      syncKeyFields();
      status(`calibrated ${boneName}: pivot [${res.pivot}], rest ${res.restR}°, scale ${res.restS}×`);
    },
    onStatus: status,
    onNeedDraw: needDraw,
  },
});

const timeline = createTimeline({
  tl: $("tl"),
  tlWrap: $("tlWrap"),
  getState: () => ({
    model: state.model,
    curAnim: state.curAnim,
    t: state.t,
    selBone: selBone(),
    selKey: kKey.selectedIndex,
    dopeSheet: state.dopeSheet,
  }),
  callbacks: {
    onSelectBone(boneName) {
      if (kBone.value !== boneName) {
        kBone.value = boneName;
        syncKeyFields();
      }
      needDraw();
    },
    onSelectKey(i) {
      selectKey(i);
      syncEditor(true);
    },
    onScrub(u) {
      kScrub.value = u;
      kScrub.oninput();
    },
    onMoveKeyStart() {
      mark("tl" + Math.random());
    },
    onMoveKey(k, newU) {
      k.u = newU;
      state.t = keyT(k);
      syncKeyFields();
      syncScrub();
      needDraw();
    },
    onMoveKeyEnd() {
      scheduleSave(true);
      syncEditor(true);
    },
  },
});

// ---------------------------------------------------------------------------
// Channel Rows & Keyframe Editor
// ---------------------------------------------------------------------------
const CHS = [
  { id: "r", label: "angle °", min: -360, max: 360, step: 1, nudge: [-15, -5, -1, 1, 5, 15] },
  { id: "x", label: "offset x", min: -600, max: 600, step: 1, nudge: [-10, -1, 1, 10] },
  { id: "y", label: "offset y", min: -600, max: 600, step: 1, nudge: [-10, -1, 1, 10] },
  { id: "s", label: "scale ×", min: 0.3, max: 2, step: 0.01, nudge: [-0.05, -0.01, 0.01, 0.05] },
  { id: "restR", label: "rest °", min: -360, max: 360, step: 1, nudge: [-5, -1, 1, 5], rest: true },
  { id: "restS", label: "rest scale", min: 0.2, max: 2, step: 0.01, nudge: [-0.05, -0.01, 0.01, 0.05], rest: true },
];
const ROW = {};
(function buildRows() {
  const box = $("chRows");
  for (const c of CHS) {
    if (c.id === "restR") box.insertAdjacentHTML("beforeend", `<div class="sub">rest pose of bone (all clips)</div>`);
    const d = document.createElement("div");
    d.className = "row";
    d.innerHTML =
      `<span class="cl">${c.label}</span><input type="range" min="${c.min}" max="${c.max}" step="${c.step}"><input type="number" step="${c.step}">` +
      c.nudge.map(v => `<button data-n="${v}">${v > 0 ? "+" : ""}${v}</button>`).join("");
    box.appendChild(d);
    const [rg, nm] = d.querySelectorAll("input");
    ROW[c.id] = { rg, nm, c, btns: [...d.querySelectorAll("button")] };
    rg.oninput = () => setValue(c.id, +rg.value);
    nm.oninput = () => {
      if (nm.value !== "" && isFinite(+nm.value)) setValue(c.id, +nm.value);
    };
    nm.onblur = syncKeyFields;
    ROW[c.id].btns.forEach(b => (b.onclick = () => setValue(c.id, getValue(c.id) + +b.dataset.n)));
  }
})();

function getValue(id) {
  const b = selBone();
  const B = state.model.bones[b];
  if (!B) return id === "s" || id === "restS" ? 1 : 0;
  if (id === "restR") return B.rest.r;
  if (id === "restS") return B.rest.s;
  const k = selKey();
  if (k) return chan(k.p, b, id);
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys || state.edit) return id === "s" ? 1 : 0;
  return samplePose(state.model, state.curAnim, state.t).bones[b][id];
}

function setValue(id, v) {
  const b = selBone();
  const c = ROW[id].c;
  if (!state.model.bones[b]) return;
  v = Math.min(c.max * 4, Math.max(c.min * 4, +v));
  v = +v.toFixed(c.step < 1 ? 3 : 2);
  if (id === "restS" && v <= 0.01) return;
  if (c.rest) {
    mark("rest" + id + b);
    state.model.bones[b].rest[id === "restR" ? "r" : "s"] = v;
    recomputeRestSoon();
    scheduleSave();
    syncKeyFields();
    needDraw();
    return;
  }
  mark(state.curAnim + id + b + (selKey() ? kKey.selectedIndex : (+kScrub.value).toFixed(2)));
  const k = editKey();
  if (!k) return;

  const clipOff = !!$("kClipOffset")?.checked;
  const prevVal = chan(k.p, b, id);
  const A = state.model.anims[state.curAnim];

  if (clipOff && A && A.keys) {
    const delta = v - prevVal;
    const ratio = prevVal ? v / prevVal : 1;
    for (const q of A.keys) {
      const curV = chan(q.p, b, id);
      const nextV = id === "s" ? Math.max(0.1, curV * ratio) : curV + delta;
      setCh(q, b, id, nextV);
    }
    scheduleSave();
    A.keys.forEach((_, idx) => refreshKeyLabel(idx));
    syncKeyFields();
    needDraw();
    return;
  }

  let childW0 = null;
  if (state.isolate) {
    const W0 = worldMatrices(state.model, keyPose(state.model, k).bones);
    childW0 = {};
    for (const ch of childrenOf(state.model, b)) {
      if (!isSep(state.model, k.p, ch)) childW0[ch] = W0[ch];
    }
  }
  setCh(k, b, id, v);
  if (childW0) {
    const Wnow = worldMatrices(state.model, keyPose(state.model, k).bones);
    for (const ch in childW0) {
      const loc = localChannelsFromWorld(
        Wnow[b],
        childW0[ch],
        state.model.bones[ch],
        neighbourR(state.model, state.curAnim, k, ch)
      );
      setCh(k, ch, "x", loc.x);
      setCh(k, ch, "y", loc.y);
      setCh(k, ch, "r", loc.r);
      setCh(k, ch, "s", loc.s);
    }
  }
  scheduleSave();
  refreshKeyLabel(kKey.selectedIndex);
  syncKeyFields();
  needDraw();
}

function nudgeR(d) {
  setValue("r", getValue("r") + d);
}

function syncScrub() {
  const A = state.model.anims[state.curAnim];
  if (!A) return;
  const k = selKey();
  const u = !state.paused || !k ? curU() : k.u;
  kScrub.value = u;
  $("kT").textContent = (u * A.dur).toFixed(2) + "s";
}

function formatKeyLabel(k, i, dur) {
  return `#${i} u=${k.u.toFixed(3)} t=${(k.u * dur).toFixed(2)}s ${k.ease || "linear"}${k.tint ? " tint" : ""} [${Object.keys(k.p).length}]`;
}

function refreshKeyLabel(i) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys || i < 0 || i >= A.keys.length || i >= kKey.options.length) return;
  kKey.options[i].text = formatKeyLabel(A.keys[i], i, A.dur);
}

function syncEditor(keepSel) {
  const A = state.model.anims[state.curAnim];
  const prevSel = kKey.selectedIndex;
  kKey.innerHTML = "";
  if (A && A.keys) {
    A.keys.forEach((k, i) => kKey.add(new Option(formatKeyLabel(k, i, A.dur), i)));
  }
  if (keepSel && prevSel < kKey.options.length) kKey.selectedIndex = prevSel;
  syncKeyFields();
  syncScrub();
  needDraw();
}

function syncKeyFields() {
  const A = state.model.anims[state.curAnim];
  const k = selKey();
  const b = selBone();
  const B = state.model.bones[b];
  const phys = !A || !!A.physics;

  for (const id in ROW) {
    const { rg, nm, c, btns } = ROW[id];
    const dis = !B || (!c.rest && phys);
    rg.disabled = nm.disabled = dis;
    btns.forEach(x => (x.disabled = dis));
    if (dis) {
      nm.value = "";
      continue;
    }
    const v = getValue(id);
    rg.value = v;
    if (document.activeElement !== nm || nm.value === "") {
      nm.value = +(+v).toFixed(c.step < 1 ? 3 : 1);
    }
  }

  kEase.disabled = kU.disabled = $("kTint").disabled = !k;
  kHide.disabled = phys || !B;
  const sm = phys ? 0 : Math.min(1, Math.max(0, Number(A.smooth) || 0));
  const ov = phys ? 0 : Math.min(1, Math.max(0, Number(A.overlap) || 0));
  const smEl = $("animSmooth");
  const ovEl = $("animOverlap");
  if (smEl) {
    smEl.disabled = phys;
    smEl.value = sm;
    if ($("animSmoothV")) $("animSmoothV").textContent = Math.round(sm * 100) + "%";
  }
  if (ovEl) {
    ovEl.disabled = phys;
    ovEl.value = ov;
    if ($("animOverlapV")) $("animOverlapV").textContent = Math.round(ov * 100) + "%";
  }
  if (k) {
    kEase.value = k.ease || "linear";
    if (document.activeElement !== kU || kU.value === "") kU.value = k.u;
    $("kTint").checked = !!k.tint;
    kHide.checked = isHiddenKey(k.p, b);
  } else {
    kU.value = "";
    $("kTint").checked = false;
    kHide.checked = !phys && B ? !!samplePose(state.model, state.curAnim, state.t).hide[b] : false;
  }

  const sep =
    !phys &&
    B &&
    (k
      ? isSep(state.model, k.p, b)
      : !!(samplePose(state.model, state.curAnim, state.t).bones[b]?.sep));

  $("bDetach").textContent = sep ? "re-attach" : "detach bone";
  $("bDetach").classList.toggle("warn", !!sep);
  $("bDetachBar").textContent = sep ? "re-attach" : "detach";
  $("bDetachBar").classList.toggle("warn", !!sep);
  $("bDetach").disabled = $("bDetachBar").disabled = $("bSnapJoint").disabled = phys || !B || !B.parent;

  const z = B ? (k ? keyPose(state.model, k).z[b] : B.z) : 0;
  const hasKeyZ = !!(k && k.p[b]?.z !== undefined);
  $("kZv").textContent = phys || !B ? "" : hasKeyZ ? "(key)" : "(rest)";
  $("kZup").disabled = $("kZdn").disabled = $("kZNum").disabled = phys || !B;
  $("kZReset").disabled = phys || !B || !hasKeyZ;
  if (document.activeElement !== $("kZNum") || $("kZNum").value === "") {
    $("kZNum").value = phys || !B ? "" : z;
  }
  $("bRestZUp").disabled = $("bRestZDn").disabled = $("bRestZNum").disabled = !B;
  $("bMirrorPos").disabled = !B || b === "root" || (!state.edit && phys);
  if (document.activeElement !== $("bRestZNum") || $("bRestZNum").value === "") {
    $("bRestZNum").value = B ? B.z : "";
  }
  const off = phys || !B ? 0 : getValue("r");
  const where = phys
    ? "physics clip: only rest rows apply"
    : k
      ? `key #${kKey.selectedIndex} of ${state.curAnim} (t=${(k.u * A.dur).toFixed(2)}s)`
      : state.edit
        ? "edit mode (rest pose)"
        : `t=${state.t.toFixed(2)}s (${$("kAuto").checked ? "auto-key ON" : "select a key"})`;
  const kInfo = $("kInfo");
  kInfo.textContent = "";
  if (B) {
    kInfo.append(document.createTextNode(where));
    if (sep) {
      kInfo.append(document.createTextNode(" · "));
      const tag = document.createElement("b");
      tag.textContent = "DETACHED";
      kInfo.append(tag);
    }
    kInfo.append(
      document.createElement("br"),
      document.createTextNode(`${b}: ${(B.rest.r + off).toFixed(1)}° (rest ${B.rest.r}° + ${(+off).toFixed(1)}°)`)
    );
  } else {
    kInfo.textContent = "no bone selected";
  }

  syncRigAuthorFields();
  syncWeaponFields();
}

function syncActiveVariantFromBone(b) {
  if (!b || !Array.isArray(b.variants) || !b.variants.length) return;
  const idx = b.activeVariant ?? 0;
  const v = b.variants[idx];
  if (!v) return;
  v.img = b.img;
  v.pivot = [b.pivot[0], b.pivot[1]];
  v.restR = b.rest.r;
  v.restS = b.rest.s;
  v.flip = !!b.flip;
  v.fx = b.fx ? clone(b.fx) : null;
}

function estimateBoneRefSpec(bName) {
  const b = state.model.bones[bName];
  if (!b) return null;
  if (b.calibRef && Number.isFinite(b.calibRef.worldLen)) return b.calibRef;
  const sz = b.img && state.imgSizes[b.img];
  if (!sz) return null;
  const Wrest = worldMatrices(state.model, {});
  const Wb = Wrest[bName];
  if (!Wb) return null;
  // Find corner farthest from pivot in local space to approximate weapon tip
  const [w, h] = sz;
  let bestCorner = [w / 2, 0];
  let bestD = 0;
  for (const pt of [[0, 0], [w, 0], [w, h], [0, h]]) {
    const d = Math.hypot(pt[0] - b.pivot[0], pt[1] - b.pivot[1]);
    if (d > bestD) { bestD = d; bestCorner = pt; }
  }
  const pWorld = [Wb[0] * b.pivot[0] + Wb[2] * b.pivot[1] + Wb[4], Wb[1] * b.pivot[0] + Wb[3] * b.pivot[1] + Wb[5]];
  const tWorld = [Wb[0] * bestCorner[0] + Wb[2] * bestCorner[1] + Wb[4], Wb[1] * bestCorner[0] + Wb[3] * bestCorner[1] + Wb[5]];
  const worldLen = Math.hypot(tWorld[0] - pWorld[0], tWorld[1] - pWorld[1]);
  const worldAng = (Math.atan2(tWorld[1] - pWorld[1], tWorld[0] - pWorld[0]) * 180) / Math.PI;
  return worldLen > 12 ? { worldAng: +worldAng.toFixed(2), worldLen: +worldLen.toFixed(2) } : null;
}

function syncWeaponFields() {
  const bName = selBone();
  const B = state.model.bones[bName];
  const hasImg = !!(B && B.img);
  const canWrap = !!(B && B.img && B.parent && state.model.bones[B.parent]?.img);

  $("bCalibWeapon").disabled = !hasImg;
  $("bCalibWeapon").classList.toggle("warn", stage.isCalibrating());
  $("bNoInheritRot").disabled = !B || !B.parent;
  $("bNoInheritRot").checked = !!(B && B.noInheritRot);

  const vSel = $("bVariantSel");
  vSel.innerHTML = "";
  const vars = B && Array.isArray(B.variants) ? B.variants : [];
  if (!B || !hasImg) {
    vSel.add(new Option("(no image)", ""));
    vSel.disabled = true;
    $("bAddVariant").disabled = !B || bName === "root";
    $("bDelVariant").disabled = true;
  } else if (!vars.length) {
    vSel.add(new Option(`${B.img} (default)`, "0"));
    vSel.disabled = true;
    $("bAddVariant").disabled = false;
    $("bDelVariant").disabled = true;
  } else {
    vars.forEach((v, i) => vSel.add(new Option(v.name || v.img || `var_${i + 1}`, String(i))));
    vSel.value = String(Math.min(vars.length - 1, Math.max(0, B.activeVariant ?? 0)));
    vSel.disabled = false;
    $("bAddVariant").disabled = false;
    $("bDelVariant").disabled = vars.length <= 1;
  }

  const go = B?.gripOverlay;
  const goOn = !!(canWrap && go && go.enabled);
  $("bHandWrap").disabled = !canWrap;
  $("bHandWrap").checked = goOn;
  $("hwRad").disabled = $("hwOx").disabled = $("hwOy").disabled = !goOn;
  $("hwRad").value = go?.rx || go?.r || 42;
  $("hwOx").value = go?.ox || 0;
  $("hwOy").value = go?.oy || 0;

  const fx = B?.fx || {};
  $("fxBri").disabled = $("fxCon").disabled = $("fxSat").disabled = $("fxHue").disabled = $("bFxReset").disabled = !hasImg;
  $("fxBri").value = fx.bri ?? 100;
  $("fxCon").value = fx.con ?? 100;
  $("fxSat").value = fx.sat ?? 100;
  $("fxHue").value = fx.hue ?? 0;
}

function syncRigAuthorFields() {
  const b = selBone();
  const B = state.model.bones[b];
  const pSel = $("bParentSel");
  pSel.innerHTML = "";
  if (!B || b === "root") {
    pSel.add(new Option("(none — root)", ""));
    pSel.disabled = true;
    $("bFlip").checked = false;
    $("bFlip").disabled = true;
    $("bRenameBone").disabled = $("bDelBone").disabled = $("bReplaceImg").disabled = true;
    return;
  }
  pSel.disabled = false;
  $("bFlip").disabled = false;
  $("bFlip").checked = !!B.flip;
  $("bRenameBone").disabled = $("bDelBone").disabled = $("bReplaceImg").disabled = false;
  for (const cand of Object.keys(state.model.bones)) {
    if (cand === b || isDescendant(state.model, b, cand)) continue;
    pSel.add(new Option(cand, cand));
  }
  pSel.value = B.parent || "root";
}

function rebuildModelUI(keepSelection = false) {
  const prevBone = keepSelection ? kBone.value : null;
  const bones = Object.keys(state.model.bones);
  kBone.innerHTML = "";
  bones.forEach(n => kBone.add(new Option(n, n)));
  if (prevBone && state.model.bones[prevBone]) kBone.value = prevBone;
  else kBone.value = imageBones(state.model)[0] || bones[0] || "root";

  // Animation chips
  const animsDiv = $("anims");
  animsDiv.innerHTML = "";
  animNames().forEach((n, idx) => {
    const btn = document.createElement("button");
    btn.textContent = idx < 9 ? `${idx + 1} ${n}` : n;
    btn.dataset.a = n;
    btn.onclick = () => play(n);
    animsDiv.appendChild(btn);
  });
  refreshAnimButtons();

  // Limb group chips
  buildLimbChips();
  updateModelMeta();
  syncEditor(keepSelection);
}

function refreshAnimButtons() {
  $("anims")
    .querySelectorAll("button")
    .forEach(b => b.classList.toggle("on", b.dataset.a === state.curAnim));
}

function buildLimbChips() {
  const box = $("limbChips");
  box.innerHTML = "";
  const groups = state.model.groups && state.model.groups.length
    ? state.model.groups
    : inferGroups(state.model.bones);
  state.model.groups = groups;

  for (const grp of groups) {
    const btn = document.createElement("button");
    btn.textContent = grp.name;
    btn.onclick = e => {
      const valid = grp.bones.filter(n => state.model.bones[n]);
      if (e.shiftKey) {
        const allOthersHidden = imageBones(state.model).every(
          n => valid.includes(n) || state.hiddenView.has(n)
        );
        state.hiddenView.clear();
        if (!allOthersHidden) {
          imageBones(state.model).forEach(n => {
            if (!valid.includes(n)) state.hiddenView.add(n);
          });
        }
      } else {
        const anyVisible = valid.some(n => !state.hiddenView.has(n));
        valid.forEach(n => (anyVisible ? state.hiddenView.add(n) : state.hiddenView.delete(n)));
      }
      refreshLimbChips();
      needDraw();
    };
    box.appendChild(btn);
  }
  refreshLimbChips();
}

function refreshLimbChips() {
  const groups = state.model.groups || [];
  $("limbChips")
    .querySelectorAll("button")
    .forEach((btn, idx) => {
      const bones = groups[idx]?.bones || [];
      btn.classList.toggle("off", bones.length > 0 && bones.every(n => state.hiddenView.has(n)));
    });
}

// ---------------------------------------------------------------------------
// Playback & Keyframe Actions
// ---------------------------------------------------------------------------
function play(name) {
  if (!state.model.anims[name]) return;
  const curPose = state.edit
    ? keyPose(state.model, { p: {} })
    : getPose(state.model, state.curAnim, state.t, state.restW, state.floor, state.imgSizes);
  state.blendFrom = curPose.world ? null : curPose;
  state.blendT = state.blendFrom ? 0 : 1;
  state.curAnim = name;
  state.t = 0;
  state.paused = false;
  refreshAnimButtons();
  syncEditor(false);
  needDraw();
}

function togglePlay() {
  state.paused = !state.paused;
  if (!state.paused) {
    const A = state.model.anims[state.curAnim];
    if (A && !A.loop && state.t >= A.dur) state.t = 0;
    kKey.selectedIndex = -1;
    syncKeyFields();
  }
  needDraw();
}

function selectKey(i) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys || i < 0 || i >= A.keys.length) return;
  kKey.selectedIndex = i;
  state.paused = true;
  state.blendT = 1;
  if (state.edit) state.edit = editEl.checked = false;
  state.t = keyT(A.keys[i]);
  syncKeyFields();
  syncScrub();
  needDraw();
}

function stepKey(dir) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return;
  let i = kKey.selectedIndex;
  if (i < 0) {
    const u = curU();
    i =
      dir > 0
        ? A.keys.findIndex(k => k.u > u + 1e-4)
        : A.keys.map(k => k.u < u - 1e-4).lastIndexOf(true);
    if (i < 0) i = dir > 0 ? 0 : A.keys.length - 1;
  } else {
    i = (i + dir + A.keys.length) % A.keys.length;
  }
  selectKey(i);
}

function addKeyAt(u, { keepPlaying = false } = {}) {
  const A = state.model.anims[state.curAnim];
  const s = samplePose(state.model, state.curAnim, u * A.dur);
  const p = {};
  for (const n in s.bones) {
    const o = {};
    for (const c of CH) {
      const v = s.bones[n][c];
      if (Math.abs(v - (c === "s" ? 1 : 0)) > 1e-3) o[c] = +v.toFixed(c === "s" ? 3 : 2);
    }
    if (s.bones[n].sep) o.sep = 1;
    if (s.hide && s.hide[n]) o.hide = 1;
    if (s.z[n] !== state.model.bones[n].z) o.z = s.z[n];
    if (Object.keys(o).length) p[n] = o;
  }
  const nk = { u, ease: "easeInOut", p };
  if (s.tint > 0.01) nk.tint = +s.tint.toFixed(2);
  A.keys.push(nk);
  A.keys.sort((a, b) => a.u - b.u);
  scheduleSave();
  syncEditor(false);
  const idx = A.keys.indexOf(nk);
  if (keepPlaying) {
    kKey.selectedIndex = idx;
    syncKeyFields();
    needDraw();
  } else {
    selectKey(idx);
  }
}

// ---------------------------------------------------------------------------
// Separate Limbs Actions
// ---------------------------------------------------------------------------
function toggleDetachSelected() {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return status("physics clip: switch to a keyframed clip");
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!b || !b.parent) return status("root cannot be detached");
  mark("detach" + bName + Math.random());
  const k = editKey();
  if (!k) return;
  const W = worldMatrices(state.model, keyPose(state.model, k).bones);
  const currentlySep = isSep(state.model, k.p, bName);
  if (!currentlySep) {
    const loc = localChannelsFromWorld(ID, W[bName], b);
    const o = (k.p[bName] = k.p[bName] || {});
    o.sep = 1;
    setCh(k, bName, "x", loc.x);
    setCh(k, bName, "y", loc.y);
    setCh(k, bName, "r", loc.r);
    setCh(k, bName, "s", loc.s);
    status(`${bName} detached (world space)`);
  } else {
    const Wp = W[b.parent] || ID;
    const loc = localChannelsFromWorld(Wp, W[bName], b, neighbourR(state.model, state.curAnim, k, bName));
    if (k.p[bName]) delete k.p[bName].sep;
    setCh(k, bName, "x", loc.x);
    setCh(k, bName, "y", loc.y);
    setCh(k, bName, "r", loc.r);
    setCh(k, bName, "s", loc.s);
    status(`${bName} re-attached to ${b.parent}`);
  }
  scheduleSave(true);
  syncEditor(true);
}

function snapSelectedToJoint() {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return status("physics clip");
  const bName = selBone();
  mark("snap" + bName + Math.random());
  const k = editKey();
  if (!k) return;
  const o = k.p[bName];
  if (o) {
    delete o.sep;
    delete o.x;
    delete o.y;
    if (!Object.keys(o).length) delete k.p[bName];
  }
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status(`${bName} snapped back to joint`);
}

function toggleIsolate() {
  state.isolate = !state.isolate;
  needDraw();
}

// ---------------------------------------------------------------------------
// Rig Authoring (Reparent, Add/Swap PNG, Rename, Delete Bone & Clip CRUD)
// ---------------------------------------------------------------------------
$("bParentSel").onchange = () => {
  const bName = selBone();
  const newParent = $("bParentSel").value;
  const b = state.model.bones[bName];
  if (!b || bName === "root" || !newParent || newParent === b.parent) return;
  if (isDescendant(state.model, bName, newParent)) return status("cannot reparent into own child");

  mark("reparent" + bName + Math.random());
  const Wrest = worldMatrices(state.model, {});
  const WpNew = Wrest[newParent] || ID;
  const loc = localChannelsFromWorld(WpNew, Wrest[bName], b);
  b.parent = newParent;
  b.pos = [+(b.pos[0] + loc.x).toFixed(1), +(b.pos[1] + loc.y).toFixed(1)];
  b.rest.r = +(b.rest.r + loc.r).toFixed(2);
  b.rest.s = +(b.rest.s * loc.s).toFixed(3);
  recomputeRest();
  scheduleSave(true);
  syncKeyFields();
  status(`reparented ${bName} → ${newParent} (world pose preserved)`);
};

$("bFlip").onchange = () => {
  const b = state.model.bones[selBone()];
  if (!b) return;
  mark("flip" + selBone() + Math.random());
  if ($("bFlip").checked) b.flip = true;
  else delete b.flip;
  scheduleSave(true);
  needDraw();
};

$("bAddBoneImg").onclick = () => $("partFileInput").click();
$("partFileInput").onchange = async e => {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  if (!files.length) return;
  try {
    const decoded = [];
    for (const f of files) {
      const dataUrl = await fileToDataUrl(f);
      const img = await dataUrlToImage(dataUrl);
      decoded.push({ f, dataUrl, img });
    }
    mark("addPart" + Math.random());
    const parent = selBone() || "root";
    let lastAdded = null;
    for (const { f, dataUrl, img } of decoded) {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      let base = f.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_") || "part";
      let key = base;
      let c = 2;
      while (state.model.bones[key] || state.assets[key]) key = `${base}_${c++}`;
      state.assets[key] = dataUrl;
      state.imgs[key] = img;
      state.imgSizes[key] = [w, h];
      const maxZ = Math.max(0, ...Object.values(state.model.bones).map(x => x.z || 0));
      state.model.bones[key] = {
        parent,
        img: key,
        pivot: [Math.round(w / 2), Math.round(h / 2)],
        pos: [0, 0],
        rest: { r: 0, s: 1 },
        z: maxZ + 1,
      };
      lastAdded = key;
    }
    state.model.groups = inferGroups(state.model.bones);
    stage.clearAlphaCache();
    recomputeRest();
    rebuildModelUI(false);
    if (lastAdded) kBone.value = lastAdded;
    syncKeyFields();
    scheduleSave(true);
    status(`added ${decoded.length} part(s) under ${parent}`);
  } catch (err) {
    status("add part failed: " + err.message);
  }
};

$("bReplaceImg").onclick = () => $("replaceFileInput").click();
$("replaceFileInput").onchange = async e => {
  const f = (e.target.files || [])[0];
  e.target.value = "";
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!f || !b) return;
  try {
    const dataUrl = await fileToDataUrl(f);
    const img = await dataUrlToImage(dataUrl);
    mark("swapImg" + bName + Math.random());
    // Allocate a unique asset key so sibling bones sharing the old asset are untouched and Undo works cleanly
    let key = `${bName}_${Date.now().toString(36)}`;
    let c = 2;
    while (state.assets[key]) key = `${bName}_${Date.now().toString(36)}_${c++}`;
    b.img = key;
    state.assets[key] = dataUrl;
    state.imgs[key] = img;
    state.imgSizes[key] = [img.naturalWidth || img.width, img.naturalHeight || img.height];
    stage.clearAlphaCache();
    recomputeRest();
    scheduleSave(true);
    status(`replaced image for ${bName}`);
  } catch (err) {
    status("swap image failed: " + err.message);
  }
};

$("bRenameBone").onclick = () => {
  const oldName = selBone();
  if (!oldName || oldName === "root") return;
  const raw = prompt("New bone name:", oldName);
  if (!raw) return;
  const newName = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!newName || newName === oldName) return;
  if (state.model.bones[newName]) return status(`bone "${newName}" already exists`);

  mark("renameBone" + Math.random());
  const nextBones = {};
  for (const k of Object.keys(state.model.bones)) {
    const entry = state.model.bones[k];
    if (entry.parent === oldName) entry.parent = newName;
    nextBones[k === oldName ? newName : k] = entry;
  }
  state.model.bones = nextBones;
  for (const A of Object.values(state.model.anims)) {
    if (!A.keys) continue;
    for (const k of A.keys) {
      if (k.p[oldName]) {
        k.p[newName] = k.p[oldName];
        delete k.p[oldName];
      }
    }
  }
  state.model.groups?.forEach(g => {
    g.bones = g.bones.map(n => (n === oldName ? newName : n));
  });
  state.model.meta.floorBones = (state.model.meta.floorBones || []).map(n => (n === oldName ? newName : n));
  state.model.meta.swapPairs = (state.model.meta.swapPairs || []).map(([a, b]) => [
    a === oldName ? newName : a,
    b === oldName ? newName : b,
  ]);
  if (state.hiddenView.has(oldName)) {
    state.hiddenView.delete(oldName);
    state.hiddenView.add(newName);
  }
  recomputeRest();
  rebuildModelUI(false);
  kBone.value = newName;
  syncKeyFields();
  scheduleSave(true);
  status(`renamed ${oldName} → ${newName}`);
};

$("bDelBone").onclick = () => {
  const name = selBone();
  if (!name || name === "root") return status("cannot delete root");
  if (!confirm(`Delete bone "${name}"? Children will be reparented to "${state.model.bones[name].parent || "root"}".`)) return;
  mark("delBone" + Math.random());
  const parent = state.model.bones[name].parent || "root";
  const Wrest = worldMatrices(state.model, {});
  const WpNew = Wrest[parent] || ID;
  for (const ch of childrenOf(state.model, name)) {
    const cb = state.model.bones[ch];
    const loc = localChannelsFromWorld(WpNew, Wrest[ch], cb);
    cb.parent = parent;
    cb.pos = [+(cb.pos[0] + loc.x).toFixed(1), +(cb.pos[1] + loc.y).toFixed(1)];
    cb.rest.r = +(cb.rest.r + loc.r).toFixed(2);
    cb.rest.s = +(cb.rest.s * loc.s).toFixed(3);
  }
  delete state.model.bones[name];
  for (const A of Object.values(state.model.anims)) {
    if (A.keys) A.keys.forEach(k => delete k.p[name]);
  }
  state.model.meta.floorBones = (state.model.meta.floorBones || []).filter(n => n !== name);
  state.model.meta.swapPairs = (state.model.meta.swapPairs || []).filter(([a, b]) => a !== name && b !== name);
  state.model.groups = inferGroups(state.model.bones);
  state.hiddenView.delete(name);
  recomputeRest();
  rebuildModelUI(false);
  scheduleSave(true);
  status(`deleted bone ${name}`);
};

// Clip CRUD
$("bAnimAdd").onclick = () => {
  const name = prompt("New animation clip name:", "attack");
  if (!name) return;
  const clean = name.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!clean) return;
  if (state.model.anims[clean]) return status(`clip "${clean}" already exists`);
  const dur = +(prompt("Duration in seconds:", "1.0") || "1.0");
  const loop = confirm("Should this clip loop? (OK = loop, Cancel = one-shot)");
  mark("addClip" + Math.random());
  state.model.anims[clean] = {
    dur: Number.isFinite(dur) && dur > 0.05 ? dur : 1.0,
    loop,
    keys: [
      { u: 0, p: {} },
      { u: 1, ease: "inOutSine", p: {} },
    ],
  };
  scheduleSave(true);
  rebuildModelUI(true);
  play(clean);
  status(`created clip "${clean}"`);
};

$("bAnimDup").onclick = () => {
  const src = state.model.anims[state.curAnim];
  if (!src) return;
  const name = prompt("Duplicate clip name:", state.curAnim + "_copy");
  if (!name) return;
  const clean = name.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!clean || state.model.anims[clean]) return status("invalid or duplicate clip name");
  mark("dupClip" + Math.random());
  state.model.anims[clean] = clone(src);
  scheduleSave(true);
  rebuildModelUI(true);
  play(clean);
  status(`duplicated "${state.curAnim}" → "${clean}"`);
};

$("bAnimEdit").onclick = () => {
  const A = state.model.anims[state.curAnim];
  if (!A) return;
  const durStr = prompt(`Duration (s) for "${state.curAnim}":`, String(A.dur));
  if (durStr === null) return;
  const dur = +durStr;
  if (!Number.isFinite(dur) || dur <= 0.05) return status("duration must be > 0.05s");
  const loop = confirm(`Loop "${state.curAnim}"? (OK = loop, Cancel = one-shot)`);
  mark("editClip" + Math.random());
  A.dur = dur;
  A.loop = loop;
  scheduleSave(true);
  syncEditor(true);
  status(`updated "${state.curAnim}" (${dur}s, ${loop ? "loop" : "one-shot"})`);
};

$("bAnimDel").onclick = () => {
  const list = animNames();
  if (list.length <= 1) return status("cannot delete the last clip");
  if (!confirm(`Delete animation clip "${state.curAnim}"?`)) return;
  mark("delClip" + Math.random());
  delete state.model.anims[state.curAnim];
  state.curAnim = animNames()[0];
  state.t = 0;
  scheduleSave(true);
  rebuildModelUI(true);
  status("deleted clip");
};

// ---------------------------------------------------------------------------
// Upload Modal & Drag-and-Drop
// ---------------------------------------------------------------------------
const uploadModal = $("uploadModal");
let pendingFiles = [];

let autoFilledUpName = "";

function openUploadModal(prefillFiles = []) {
  pendingFiles = Array.from(prefillFiles);
  $("upName").value = "";
  autoFilledUpName = "";
  $("upStatus").textContent = "";
  refreshPendingFiles();
  uploadModal.hidden = false;
}

function closeUploadModal() {
  uploadModal.hidden = true;
  pendingFiles = [];
  autoFilledUpName = "";
}

function mergePendingFiles(addedFiles) {
  const map = new Map();
  for (const f of pendingFiles) map.set(f.webkitRelativePath || f.name, f);
  for (const f of Array.from(addedFiles || [])) map.set(f.webkitRelativePath || f.name, f);
  pendingFiles = Array.from(map.values());
  refreshPendingFiles();
}

function refreshPendingFiles() {
  const listEl = $("upFileList");
  const hintEl = $("upRigHint");
  const btn = $("upImport");
  if (!pendingFiles.length) {
    hintEl.textContent = "No files queued yet.";
    listEl.textContent = "";
    btn.disabled = true;
    return;
  }
  const active = pendingFiles.filter(f => !/(^|[\\/])previews[\\/]/i.test(f.webkitRelativePath || f.name));
  if (!active.length) {
    hintEl.textContent = "Only preview images queued (ignored) — add rig-seed.json, rig.json, or part PNGs.";
    listEl.textContent = `${pendingFiles.length} preview file(s) ignored.`;
    btn.disabled = true;
    return;
  }
  const rigJson = active.find(f => /^(rig|rig-seed)\.json$|\.(rig|rigpack)\.json$/i.test(f.name));
  const imgCount = active.filter(f => /\.(png|webp|jpe?g|gif)$/i.test(f.name) || f.type?.startsWith("image/")).length;
  const preview = active.slice(0, 6).map(f => f.name).join(", ");
  const extra = active.length > 6 ? ` (+${active.length - 6} more)` : "";
  listEl.textContent = `${active.length} file(s): ${preview}${extra}`;
  if (rigJson) {
    hintEl.textContent = `Pre-wired rig queued: ${rigJson.name} + ${imgCount} part image(s) (hierarchy, pivots, z, flip, groups & idle clip).`;
  } else {
    hintEl.textContent = `${imgCount} image(s) queued — add rig-seed.json / rig.json for pre-wired rig, or import as flat parts / auto-sliced sheet.`;
  }
  const nameInput = $("upName");
  const isUntouchedOrAuto = !nameInput.value || nameInput.value === autoFilledUpName;
  if (isUntouchedOrAuto) {
    if (rigJson) {
      const base = rigJson.name.replace(/\.[^.]+$/, "").replace(/\.(rig|rigpack)$/i, "");
      if (base && !/^(rig|rig-seed|crops|cut|rig-config)$/i.test(base)) {
        nameInput.value = base;
        autoFilledUpName = base;
      } else {
        // Leave blank so importFromFiles uses rig-seed.json's creature / meta.name
        nameInput.value = "";
        autoFilledUpName = "";
      }
    } else if (active.length === 1) {
      const first = (active[0]?.name || "").replace(/\.[^.]+$/, "").replace(/\.(rig|rigpack)$/i, "");
      if (first && !/^(rig|rig-seed|crops|cut|rig-config)$/i.test(first)) {
        nameInput.value = first;
        autoFilledUpName = first;
      }
    }
  }
  btn.disabled = false;
}

$("bUploadOpen").onclick = () => openUploadModal();
$("bUploadClose").onclick = $("upCancel").onclick = closeUploadModal;
$("upPickFiles").onclick = () => $("upFilesInput").click();
$("upClearFiles").onclick = () => {
  pendingFiles = [];
  $("upName").value = "";
  $("upStatus").textContent = "";
  refreshPendingFiles();
};
$("upTrySampleSheet").onclick = async () => {
  $("upStatus").textContent = "fetching sample parts sheet...";
  try {
    const resp = await fetch("samples/skeleton-boss/source/boss-parts-sheet.webp");
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const file = new File([blob], "boss-parts-sheet.webp", { type: blob.type || "image/webp" });
    pendingFiles = [file];
    $("upSliceSheet").checked = true;
    $("upName").value = "boss-auto-sliced";
    $("upStatus").textContent = "sample sheet ready — click import model to auto-slice!";
    refreshPendingFiles();
  } catch (err) {
    $("upStatus").textContent = "Sample sheet fetch failed: " + err.message;
  }
};
$("upFilesInput").onchange = e => {
  mergePendingFiles(e.target.files);
  e.target.value = "";
};

const upDrop = $("upDrop");
upDrop.onclick = e => {
  if (e.target.closest("button, input")) return;
  $("upFilesInput").click();
};
upDrop.ondragover = e => {
  e.preventDefault();
  upDrop.classList.add("over");
};
upDrop.ondragleave = () => upDrop.classList.remove("over");
upDrop.ondrop = e => {
  e.preventDefault();
  upDrop.classList.remove("over");
  if (e.dataTransfer?.files?.length) {
    mergePendingFiles(e.dataTransfer.files);
  }
};

$("upImport").onclick = async () => {
  if (!pendingFiles.length) return;
  $("upImport").disabled = true;
  $("upStatus").textContent = "processing files...";
  try {
    const res = await importFromFiles(pendingFiles, {
      modelName: $("upName").value.trim(),
      sliceSingleImage: $("upSliceSheet").checked,
      alphaThreshold: +$("upAlpha").value || 20,
      minArea: +$("upMinArea").value || 120,
    });
    await activateModel({ id: null, model: res.model, assets: res.assets, saveToDb: true });
    closeUploadModal();
    status(res.note);
  } catch (err) {
    $("upStatus").textContent = "Error: " + err.message;
    $("upImport").disabled = false;
  }
};

// Direct drag-and-drop onto canvas viewport
const cvWrap = $("cvWrap");
const dropOverlay = $("dropOverlay");
let dragDepth = 0;
cvWrap.ondragenter = e => {
  e.preventDefault();
  dragDepth++;
  dropOverlay.hidden = false;
};
cvWrap.ondragover = e => e.preventDefault();
cvWrap.ondragleave = () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.hidden = true;
};
cvWrap.ondrop = e => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  if (e.dataTransfer?.files?.length) {
    openUploadModal(e.dataTransfer.files);
  }
};

// Model library actions
$("modelSelect").onchange = async () => {
  const id = $("modelSelect").value;
  if (!id) return;
  const rec = await getModelRecord(id);
  if (rec) {
    await activateModel({ id: rec.id, model: rec.model, assets: rec.assets, saveToDb: false });
    status(`loaded model "${rec.name}"`);
  }
};

$("bOpenFolder").onclick = async () => {
  try {
    const res = await openLocalFolder();
    if (!res) return;
    await activateModel({
      id: null,
      model: res.model,
      assets: res.assets,
      dirHandle: res.dirHandle,
      saveToDb: true,
    });
    status(res.note);
  } catch (err) {
    if (err?.name !== "AbortError") status("Folder open: " + err.message);
  }
};

$("bSaveLocal").onclick = async () => {
  await flushSave(exportDetails.open, !!state.dirHandle);
  if (!state.dirHandle) status(`saved "${state.model.meta.name}" to browser library`);
};

$("bRenameModel").onclick = async () => {
  const next = prompt("Model name:", state.model.meta.name);
  if (!next || !next.trim()) return;
  state.model.meta.name = next.trim();
  updateModelMeta();
  await flushSave(exportDetails.open, false);
  status(`renamed model to "${state.model.meta.name}"`);
};

$("bDupModel").onclick = async () => {
  const copy = clone(state.model);
  copy.meta.name = state.model.meta.name + "-copy";
  await activateModel({ id: null, model: copy, assets: clone(state.assets), saveToDb: true });
  status(`duplicated model as "${copy.meta.name}"`);
};

$("bDelModel").onclick = async () => {
  if (!state.recordId) return status("model is not saved in library");
  if (!confirm(`Delete "${state.model.meta.name}" from browser library?`)) return;
  await deleteModelRecord(state.recordId);
  state.recordId = null;
  const rest = await listModels();
  if (rest.length) {
    const rec = await getModelRecord(rest[0].id);
    if (rec) await activateModel({ id: rec.id, model: rec.model, assets: rec.assets });
  } else {
    await activateModel({ id: null, model: createStarterProject(), assets: renderStarterAssets() });
  }
  status("model deleted from library");
};

async function loadBuiltInSample(sampleId) {
  if (sampleId === "starter") {
    await activateModel({
      id: null,
      model: createStarterProject(),
      assets: renderStarterAssets(),
      saveToDb: false,
    });
    status("loaded built-in starter dummy");
    return true;
  }
  const resp = await fetch("samples/index.json");
  if (!resp.ok) throw new Error("samples/index.json unavailable");
  const catalog = await resp.json();
  const entry = catalog.find(s => s.id === sampleId);
  if (!entry) throw new Error(`unknown sample: ${sampleId}`);
  const rigResp = await fetch(entry.rigUrl);
  if (!rigResp.ok) throw new Error(`failed to fetch ${entry.rigUrl}`);
  const raw = await rigResp.json();
  const model = normalizeProject(raw, entry.id);
  const assets = {};
  for (const b of Object.values(model.bones)) {
    if (b.img && !assets[b.img]) assets[b.img] = `${entry.partsBase}${b.img}.png`;
  }
  await activateModel({ id: null, model, assets, saveToDb: false });
  status(`loaded sample "${entry.label}"`);
  return true;
}

$("sampleSelect").onchange = async () => {
  const id = $("sampleSelect").value;
  if (!id) return;
  try {
    await loadBuiltInSample(id);
  } catch (e) {
    status("sample load failed: " + e.message);
  } finally {
    $("sampleSelect").value = "";
  }
};

// ---------------------------------------------------------------------------
// Keyframe, Toolbar, Export, and Keyboard Wiring
// ---------------------------------------------------------------------------
function zStep(d) {
  if (state.edit) return restZStep(d);
  mark("z" + d + Math.random());
  const k = editKey();
  if (!k) return;
  const b = selBone();
  const z = keyPose(state.model, k).z;
  const others = imageBones(state.model).filter(n => n !== b).map(n => z[n]).sort((x, y) => x - y);
  const cz = z[b];
  let nz;
  if (d > 0) {
    const above = others.filter(v => v > cz);
    nz = above.length ? (above.length > 1 ? (above[0] + above[1]) / 2 : above[0] + 1) : cz + 1;
  } else {
    const below = others.filter(v => v < cz).reverse();
    nz = below.length ? (below.length > 1 ? (below[0] + below[1]) / 2 : below[0] - 1) : cz - 1;
  }
  (k.p[b] = k.p[b] || {}).z = +nz.toFixed(3);
  loopSync(k);
  scheduleSave();
  syncEditor(true);
}

function restZStep(d) {
  const b = selBone();
  const B = state.model.bones[b];
  if (!B) return;
  mark("restZ" + b + Math.random());
  const others = imageBones(state.model).filter(n => n !== b).map(n => state.model.bones[n].z).sort((x, y) => x - y);
  const cz = B.z;
  let nz;
  if (d > 0) {
    const above = others.filter(v => v > cz);
    nz = above.length ? (above.length > 1 ? (above[0] + above[1]) / 2 : above[0] + 1) : cz + 1;
  } else {
    const below = others.filter(v => v < cz).reverse();
    nz = below.length ? (below.length > 1 ? (below[0] + below[1]) / 2 : below[0] - 1) : cz - 1;
  }
  B.z = +nz.toFixed(3);
  scheduleSave(true);
  syncKeyFields();
  needDraw();
  status(`base Z of ${b} = ${B.z}`);
}

function mirrorBonePosition() {
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!b || bName === "root") return status("select a non-root bone to mirror");
  const cx = state.restBounds ? (state.restBounds.x0 + state.restBounds.x1) * 0.5 : 0;

  if (state.edit) {
    mark("mirrorRest" + bName + Math.random());
    const Wrest = worldMatrices(state.model, {});
    const { wx, wy, wr, ws } = boneWorldTRS(Wrest[bName], b);
    const Wtarget = mul(mul(mul(T(2 * cx - wx, wy), R(-wr)), S(ws)), T(-b.pivot[0], -b.pivot[1]));
    const Wp = b.parent && Wrest[b.parent] ? Wrest[b.parent] : ID;
    const loc = localChannelsFromWorld(Wp, Wtarget, b);
    b.pos = [+(b.pos[0] + loc.x).toFixed(1), +(b.pos[1] + loc.y).toFixed(1)];
    b.rest.r = +(b.rest.r + loc.r).toFixed(2);
    if (b.flip) delete b.flip; else b.flip = true;
    recomputeRest();
    scheduleSave(true);
    syncKeyFields();
    status(`mirrored rest position of ${bName}`);
    return;
  }

  mark("mirrorBone" + bName + Math.random());
  const k = editKey();
  if (!k) return;
  const W = worldMatrices(state.model, keyPose(state.model, k).bones);
  const { wx, wy, wr, ws } = boneWorldTRS(W[bName], b);
  const Wtarget = mul(mul(mul(T(2 * cx - wx, wy), R(-wr)), S(ws)), T(-b.pivot[0], -b.pivot[1]));
  const Wp = !isSep(state.model, k.p, bName) && b.parent && W[b.parent] ? W[b.parent] : ID;
  const loc = localChannelsFromWorld(Wp, Wtarget, b, neighbourR(state.model, state.curAnim, k, bName));
  setCh(k, bName, "x", loc.x);
  setCh(k, bName, "y", loc.y);
  setCh(k, bName, "r", loc.r);
  scheduleSave(true);
  syncEditor(true);
  status(`mirrored ${bName} across center`);
}

function mirrorFullPose() {
  mark("mirrorPose" + Math.random());
  const k = editKey();
  if (!k) return;
  const pairs = state.model.meta.swapPairs || [];
  for (const [l, r] of pairs) {
    const a = k.p[l];
    const b = k.p[r];
    delete k.p[l];
    delete k.p[r];
    if (b) k.p[l] = b;
    if (a) k.p[r] = a;
  }
  for (const bName of Object.keys(k.p)) {
    const o = k.p[bName];
    if (!o) continue;
    if (o.x !== undefined) o.x = +(-o.x).toFixed(2);
    if (o.r !== undefined) o.r = +(-o.r).toFixed(2);
  }
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status("mirrored full pose horizontally");
}

function fixSpin(bones) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return status("physics clip: nothing to fix");
  mark("fixspin" + Math.random());
  let n = 0;
  for (const b of bones) {
    const K = A.keys;
    const end = A.loop ? K.length - 1 : K.length;
    for (let i = 1; i < end; i++) {
      const prev = chan(K[i - 1].p, b, "r");
      const r = chan(K[i].p, b, "r");
      const nr = nearEquiv(r, prev);
      if (nr !== r) {
        const o = (K[i].p[b] = K[i].p[b] || {});
        if (Math.abs(nr) < 1e-6) delete o.r;
        else o.r = nr;
        if (!Object.keys(o).length) delete K[i].p[b];
        n++;
      }
    }
  }
  scheduleSave(true);
  syncEditor(true);
  const left = [...new Set(bones.filter(b => spinsOf(state.model, state.curAnim, b).length))];
  status(n ? `fixed ${n} spin key(s)` + (left.length ? `; still >180°: ${left.join(", ")}` : "") : "no spin to fix");
}

kKey.onchange = () => selectKey(kKey.selectedIndex);
kBone.onchange = () => {
  syncKeyFields();
  needDraw();
};
kEase.onchange = () => {
  const k = selKey();
  if (!k) return;
  mark("ease");
  k.ease = kEase.value;
  scheduleSave();
  syncEditor(true);
};
$("kTint").onchange = () => {
  const k = selKey();
  if (!k) return;
  mark("tint");
  if ($("kTint").checked) k.tint = 1;
  else delete k.tint;
  scheduleSave();
  syncEditor(true);
};
kHide.onchange = () => {
  mark("hide" + Math.random());
  const k = editKey();
  if (!k) return;
  const b = selBone();
  if (kHide.checked) (k.p[b] = k.p[b] || {}).hide = 1;
  else if (k.p[b]) {
    delete k.p[b].hide;
    if (!Object.keys(k.p[b]).length) delete k.p[b];
  }
  loopSync(k);
  scheduleSave();
  syncEditor(true);
};
kU.onchange = () => {
  const A = state.model.anims[state.curAnim];
  const i = kKey.selectedIndex;
  const k = selKey();
  if (!k) return;
  if (i === 0 || i === A.keys.length - 1) {
    status("first and last keys stay at u=0 and u=1");
    syncKeyFields();
    return;
  }
  const raw = +kU.value;
  if (!Number.isFinite(raw)) {
    syncKeyFields();
    return;
  }
  const minU = A.keys[i - 1].u + 0.002;
  const maxU = A.keys[i + 1].u - 0.002;
  if (minU > maxU) {
    syncKeyFields();
    return;
  }
  const v = Math.min(maxU, Math.max(minU, raw));
  mark("u");
  k.u = +v.toFixed(3);
  scheduleSave();
  syncEditor(true);
  selectKey(i);
};
$("kZup").onclick = () => zStep(1);
$("kZdn").onclick = () => zStep(-1);
$("kZNum").onchange = () => {
  const v = +$("kZNum").value;
  if (!Number.isFinite(v)) return syncKeyFields();
  mark("znum" + Math.random());
  const k = editKey();
  if (!k) return;
  const b = selBone();
  (k.p[b] = k.p[b] || {}).z = +v.toFixed(3);
  loopSync(k);
  scheduleSave();
  syncEditor(true);
};
$("kZReset").onclick = () => {
  mark("zreset" + Math.random());
  const k = editKey();
  if (!k) return;
  const b = selBone();
  if (k.p[b]) {
    delete k.p[b].z;
    if (!Object.keys(k.p[b]).length) delete k.p[b];
  }
  loopSync(k);
  scheduleSave();
  syncEditor(true);
};
$("bRestZUp").onclick = () => restZStep(1);
$("bRestZDn").onclick = () => restZStep(-1);
$("bRestZNum").onchange = () => {
  const b = selBone();
  const B = state.model.bones[b];
  const v = +$("bRestZNum").value;
  if (!B || !Number.isFinite(v)) return syncKeyFields();
  mark("restZNum" + b + Math.random());
  B.z = +v.toFixed(3);
  scheduleSave(true);
  syncKeyFields();
  needDraw();
};
$("bMirrorPos").onclick = mirrorBonePosition;
$("kMirrorPose").onclick = mirrorFullPose;
function addOrSelectKeyAt(u) {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return status("physics clip: no keys");
  const uq = +u.toFixed(3);
  const ex = A.keys.findIndex(k => Math.abs(k.u - uq) < 1e-3);
  if (ex >= 0) {
    selectKey(ex);
    return status("selected existing key");
  }
  mark("add" + Math.random());
  addKeyAt(uq);
  status(`added key at t=${(uq * A.dur).toFixed(2)}s`);
}
$("kAdd").onclick = () => addOrSelectKeyAt(+kScrub.value);
$("kDel").onclick = () => {
  const A = state.model.anims[state.curAnim];
  const i = kKey.selectedIndex;
  if (!A || !A.keys || i < 0) return status("select a key to delete");
  if (A.keys.length <= 2) return status("clip needs at least 2 keys");
  if (i === 0 || i === A.keys.length - 1) return status("cannot delete first/last key");
  mark("del" + Math.random());
  A.keys.splice(i, 1);
  scheduleSave(true);
  syncEditor(true);
  selectKey(Math.min(i, A.keys.length - 1));
};
$("kDup").onclick = () => {
  const A = state.model.anims[state.curAnim];
  const i = kKey.selectedIndex;
  if (!A || !A.keys || i <= 0) return status("select a key after #0");
  mark("dup" + Math.random());
  A.keys[i].p = clone(A.keys[i - 1].p);
  loopSync(A.keys[i]);
  scheduleSave(true);
  syncEditor(true);
  status(`key #${i} copied key #${i - 1}`);
};
$("kCopy").onclick = () => {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return;
  const k = selKey();
  CLIP = k
    ? clone(k.p)
    : (() => {
        const s = samplePose(state.model, state.curAnim, state.t);
        const p = {};
        for (const n in s.bones) {
          const o = {};
          for (const c of CH) {
            const v = s.bones[n][c];
            if (Math.abs(v - (c === "s" ? 1 : 0)) > 1e-3) o[c] = +v.toFixed(c === "s" ? 3 : 2);
          }
          if (s.bones[n].sep) o.sep = 1;
          if (s.hide && s.hide[n]) o.hide = 1;
          if (Object.keys(o).length) p[n] = o;
        }
        return p;
      })();
  status("pose copied");
};
$("kPaste").onclick = () => {
  if (!CLIP) return status("copy a pose first");
  mark("paste" + Math.random());
  const k = editKey();
  if (!k) return;
  k.p = clone(CLIP);
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status("pose pasted");
};
$("kSwap").onclick = () => {
  const pairs = state.model.meta.swapPairs || [];
  if (!pairs.length) return status("no L/R bone pairs detected on this model");
  mark("swap" + Math.random());
  const k = editKey();
  if (!k) return;
  for (const [l, r] of pairs) {
    const a = k.p[l];
    const b = k.p[r];
    delete k.p[l];
    delete k.p[r];
    if (b) k.p[l] = b;
    if (a) k.p[r] = a;
  }
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status(`swapped ${pairs.length} L/R pair(s)`);
};
$("kBoneReset").onclick = () => {
  mark("breset" + Math.random());
  const k = editKey();
  if (!k) return;
  delete k.p[selBone()];
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status(selBone() + " reset in key");
};
$("kBoneCopy").onclick = () => {
  const b = selBone();
  const k = selKey();
  BCLIP = k ? clone(k.p[b] || {}) : Object.fromEntries(CH.map(c => [c, getValue(c)]));
  status(b + " copied");
};
$("kBonePaste").onclick = () => {
  if (!BCLIP) return status("copy a bone first");
  mark("bpaste" + Math.random());
  const k = editKey();
  if (!k) return;
  const b = selBone();
  const src = clone(BCLIP);
  k.p[b] = clone(src);
  for (const c of CH) if (src[c] !== undefined) setCh(k, b, c, src[c]);
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status("pasted onto " + b);
};

$("kAuto").onchange = syncKeyFields;
$("kOnion").onchange = () => {
  state.onion = $("kOnion").checked;
  needDraw();
};
kScrub.oninput = () => {
  const A = state.model.anims[state.curAnim];
  if (!A) return;
  state.paused = true;
  state.blendT = 1;
  const u = +kScrub.value;
  state.t = A.loop && u >= 1 ? A.dur - 1e-4 : u * A.dur;
  $("kT").textContent = (u * A.dur).toFixed(2) + "s";
  kKey.selectedIndex = A.keys ? A.keys.findIndex(k => Math.abs(k.u - u) < 0.006) : -1;
  syncKeyFields();
  needDraw();
};

$("speed").oninput = () => {
  state.speed = +$("speed").value;
  $("speedv").textContent = state.speed.toFixed(2);
  needDraw();
};
if ($("animSmooth")) {
  $("animSmooth").oninput = () => {
    const A = state.model.anims[state.curAnim];
    if (!A || A.physics) return;
    mark("smooth_" + state.curAnim);
    const v = +$("animSmooth").value;
    if (v <= 0.001) delete A.smooth; else A.smooth = +v.toFixed(2);
    if ($("animSmoothV")) $("animSmoothV").textContent = Math.round(v * 100) + "%";
    scheduleSave();
    needDraw();
  };
}
if ($("animOverlap")) {
  $("animOverlap").oninput = () => {
    const A = state.model.anims[state.curAnim];
    if (!A || A.physics) return;
    mark("overlap_" + state.curAnim);
    const v = +$("animOverlap").value;
    if (v <= 0.001) delete A.overlap; else A.overlap = +v.toFixed(2);
    if ($("animOverlapV")) $("animOverlapV").textContent = Math.round(v * 100) + "%";
    scheduleSave();
    needDraw();
  };
}
editEl.onchange = () => {
  state.edit = editEl.checked;
  syncKeyFields();
  needDraw();
};

// Weapons, Hand-Wrap, Variants & Color Match controls
$("bCalibWeapon").onclick = () => {
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!b || !b.img) return status("select a bone with an image to calibrate");
  if (stage.isCalibrating()) {
    stage.cancelCalibrate();
    syncWeaponFields();
    return status("calibration cancelled");
  }
  stage.startCalibrate(bName);
  syncWeaponFields();
  status(`calibrating ${bName}: click 1 = GRIP (handle), click 2 = TIP`);
};

$("bNoInheritRot").onchange = () => {
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!b || !b.parent) return;
  mark("noInheritRot_" + bName);
  if ($("bNoInheritRot").checked) b.noInheritRot = true;
  else delete b.noInheritRot;
  recomputeRest();
  scheduleSave(true);
  needDraw();
};

$("bAddVariant").onclick = () => $("variantFileInput").click();
$("variantFileInput").onchange = async e => {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  const bName = selBone();
  const b = state.model.bones[bName];
  if (!files.length || !b) return;
  mark("addVariant_" + bName + "_" + Math.random());

  // Snapshot existing weapon reference angle/length BEFORE swapping
  if (!b.calibRef) {
    const est = estimateBoneRefSpec(bName);
    if (est) b.calibRef = est;
  }
  if (!Array.isArray(b.variants) || !b.variants.length) {
    b.variants = b.img
      ? [{
          name: b.img,
          img: b.img,
          pivot: [b.pivot[0], b.pivot[1]],
          restR: b.rest.r,
          restS: b.rest.s,
          flip: !!b.flip,
          fx: b.fx ? clone(b.fx) : null,
        }]
      : [];
    b.activeVariant = 0;
  } else {
    syncActiveVariantFromBone(b);
  }

  let lastIdx = b.activeVariant || 0;
  for (const f of files) {
    const dataUrl = await fileToDataUrl(f);
    const img = await dataUrlToImage(dataUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    let base = f.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]/g, "_") || "variant";
    let key = base;
    let c = 2;
    while (state.assets[key]) key = `${base}_${c++}`;
    state.assets[key] = dataUrl;
    state.imgs[key] = img;
    state.imgSizes[key] = [w, h];
    b.variants.push({
      name: base,
      img: key,
      pivot: [Math.round(w / 2), Math.round(h / 2)],
      restR: b.rest.r,
      restS: b.rest.s,
      flip: !!b.flip,
      fx: null,
    });
    lastIdx = b.variants.length - 1;
  }
  applyVariantOnBone(b, lastIdx);
  stage.clearAlphaCache();
  recomputeRest();
  scheduleSave(true);
  syncKeyFields();
  status(`added ${files.length} variant(s) on ${bName} — click "calibrate grip→tip" to snap handle & size`);
};

function applyVariantOnBone(b, idx) {
  if (!b || !Array.isArray(b.variants) || !b.variants[idx]) return;
  const v = b.variants[idx];
  b.activeVariant = idx;
  b.img = v.img;
  b.pivot = [v.pivot[0], v.pivot[1]];
  b.rest.r = v.restR;
  b.rest.s = v.restS;
  if (v.flip) b.flip = true; else delete b.flip;
  if (v.fx) b.fx = clone(v.fx); else delete b.fx;
}

$("bVariantSel").onchange = () => {
  const b = state.model.bones[selBone()];
  const nextIdx = +$("bVariantSel").value;
  if (!b || !Array.isArray(b.variants) || !b.variants[nextIdx]) return;
  mark("switchVariant_" + selBone() + "_" + Math.random());
  syncActiveVariantFromBone(b);
  applyVariantOnBone(b, nextIdx);
  stage.clearAlphaCache();
  recomputeRest();
  scheduleSave(true);
  syncKeyFields();
  status(`switched ${selBone()} to variant "${b.variants[nextIdx].name}"`);
};

$("bDelVariant").onclick = () => {
  const b = state.model.bones[selBone()];
  if (!b || !Array.isArray(b.variants) || b.variants.length <= 1) return;
  mark("delVariant_" + selBone() + "_" + Math.random());
  const idx = Math.min(b.variants.length - 1, Math.max(0, b.activeVariant ?? 0));
  b.variants.splice(idx, 1);
  applyVariantOnBone(b, Math.min(idx, b.variants.length - 1));
  stage.clearAlphaCache();
  recomputeRest();
  scheduleSave(true);
  syncKeyFields();
  status(`deleted variant on ${selBone()}`);
};

function updateHandWrap() {
  const b = state.model.bones[selBone()];
  if (!b || !b.parent) return;
  mark("handWrap_" + selBone());
  const enabled = $("bHandWrap").checked;
  if (!enabled) {
    if (b.gripOverlay) b.gripOverlay.enabled = false;
  } else {
    const r = +$("hwRad").value || 42;
    b.gripOverlay = {
      enabled: true,
      sourceBone: b.parent,
      rx: r,
      ry: r,
      ox: +$("hwOx").value || 0,
      oy: +$("hwOy").value || 0,
    };
  }
  scheduleSave();
  syncWeaponFields();
  needDraw();
}
$("bHandWrap").onchange = updateHandWrap;
$("hwRad").oninput = $("hwOx").oninput = $("hwOy").oninput = updateHandWrap;

function updateBoneFx() {
  const b = state.model.bones[selBone()];
  if (!b) return;
  mark("fx_" + selBone());
  const bri = +$("fxBri").value;
  const con = +$("fxCon").value;
  const sat = +$("fxSat").value;
  const hue = +$("fxHue").value;
  if (bri === 100 && con === 100 && sat === 100 && hue === 0) {
    delete b.fx;
  } else {
    b.fx = { bri, con, sat, hue };
  }
  syncActiveVariantFromBone(b);
  scheduleSave();
  needDraw();
}
$("fxBri").oninput = $("fxCon").oninput = $("fxSat").oninput = $("fxHue").oninput = updateBoneFx;
$("bFxReset").onclick = () => {
  const b = state.model.bones[selBone()];
  if (!b) return;
  mark("fxReset_" + selBone());
  delete b.fx;
  syncActiveVariantFromBone(b);
  scheduleSave();
  syncWeaponFields();
  needDraw();
};

// Separate limbs controls
$("bDetach").onclick = $("bDetachBar").onclick = toggleDetachSelected;
$("bSnapJoint").onclick = snapSelectedToJoint;
$("bIsolateSide").onclick = $("bIsolateBar").onclick = toggleIsolate;
$("spread").oninput = () => {
  state.spread = +$("spread").value;
  $("spreadv").textContent = Math.round(state.spread * 100) + "%";
  needDraw();
};
$("bSpread0").onclick = () => {
  state.spread = 0;
  $("spread").value = 0;
  $("spreadv").textContent = "0%";
  needDraw();
};
$("bShowAll").onclick = () => {
  state.hiddenView.clear();
  refreshLimbChips();
  needDraw();
};
$("bSoloBone").onclick = () => {
  const b = selBone();
  const othersHidden = imageBones(state.model).every(n => n === b || state.hiddenView.has(n));
  state.hiddenView.clear();
  if (!othersHidden) {
    imageBones(state.model).forEach(n => {
      if (n !== b) state.hiddenView.add(n);
    });
  }
  refreshLimbChips();
  needDraw();
};

// Export / Import JSON & PNGs
const exportBlobUrls = [];
function clearExportBox() {
  while (exportBlobUrls.length) URL.revokeObjectURL(exportBlobUrls.pop());
  $("exports").innerHTML = "";
}
function downloadText(filename, text, type = "application/json") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$("exportJson").onclick = () => {
  const s = JSON.stringify(state.model, null, 2);
  jsonEl.value = s;
  downloadText(`${state.model.meta.name}.rig.json`, s);
  status(`exported ${state.model.meta.name}.rig.json`);
};
function inlineAssetsForPack() {
  const out = {};
  for (const [k, src] of Object.entries(state.assets || {})) {
    if (typeof src === "string" && src.startsWith("data:")) {
      out[k] = src;
    } else if (state.imgs[k]) {
      const im = state.imgs[k];
      const c = document.createElement("canvas");
      c.width = im.naturalWidth || im.width;
      c.height = im.naturalHeight || im.height;
      c.getContext("2d").drawImage(im, 0, 0);
      out[k] = c.toDataURL("image/png");
    }
  }
  return out;
}

$("exportPack").onclick = () => {
  const pack = buildRigPack(state.model, inlineAssetsForPack());
  downloadText(`${state.model.meta.name}.rigpack.json`, JSON.stringify(pack));
  status(`exported portable ${state.model.meta.name}.rigpack.json`);
};
$("exportPoses").onclick = () => {
  const box = $("exports");
  clearExportBox();
  const frames = state.model.meta.export?.frames || animNames().map(a => [a, 0]);
  try {
    for (const [a, tt] of frames) {
      if (!state.model.anims[a]) continue;
      const l = document.createElement("a");
      l.href = stage.renderExport(a, tt);
      l.download = `${state.model.meta.name}-${a}.png`;
      l.textContent = a + ".png";
      box.appendChild(l);
    }
    status(`exported ${box.children.length} pose PNG(s)`);
  } catch (e) {
    status("export failed: " + e.message);
  }
};
$("exportLimbs").onclick = () => {
  const box = $("exports");
  clearExportBox();
  try {
    const pose = state.edit
      ? keyPose(state.model, { p: {} })
      : getPose(state.model, state.curAnim, state.t, state.restW, state.floor, state.imgSizes);
    for (const n of imageBones(state.model)) {
      if (state.hiddenView.has(n) || (pose.hide && pose.hide[n])) continue;
      const l = document.createElement("a");
      l.href = stage.renderExport(state.curAnim, state.t, n, state.edit);
      l.download = `${state.model.meta.name}-${state.edit ? "rest" : state.curAnim}-${n}.png`;
      l.textContent = n + ".png";
      box.appendChild(l);
    }
    status(`exported ${box.children.length} separate limb PNG(s)`);
  } catch (e) {
    status("limb export failed: " + e.message);
  }
};
$("exportSheet").onclick = () => {
  const box = $("exports");
  clearExportBox();
  try {
    const frameCount = Math.min(64, Math.max(2, Math.floor(+$("expFrames").value || 8)));
    const frameSize = Math.min(1024, Math.max(64, Math.floor(+$("expSize").value || 512)));
    const layout = $("expLayout").value === "grid" ? "grid" : "strip";
    const { dataUrl, meta } = renderSpritesheet({
      model: state.model,
      animName: state.curAnim,
      frameCount,
      frameSize,
      layout,
      drawFrameToCanvas: stage.drawFrameToCanvas,
    });
    const base = `${state.model.meta.name}-${state.curAnim}-sheet`;
    const imgLink = document.createElement("a");
    imgLink.href = dataUrl;
    imgLink.download = `${base}.png`;
    imgLink.textContent = `${base}.png (${meta.width}x${meta.height})`;
    box.appendChild(imgLink);

    const jsonUrl = URL.createObjectURL(new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }));
    exportBlobUrls.push(jsonUrl);
    const metaLink = document.createElement("a");
    metaLink.href = jsonUrl;
    metaLink.download = `${base}.json`;
    metaLink.textContent = `${base}.json`;
    box.appendChild(metaLink);
    status(`baked ${frameCount}-frame ${layout} spritesheet (${meta.width}x${meta.height})`);
  } catch (e) {
    status("spritesheet export failed: " + e.message);
  }
};
$("exportRuntime").onclick = () => {
  const rt = buildRuntimeJson(state.model);
  downloadText(`${state.model.meta.name}.runtime.json`, JSON.stringify(rt));
  status(`exported lightweight ${state.model.meta.name}.runtime.json`);
};
$("exportDragonBones").onclick = () => {
  const db = buildDragonBonesJson(state.model, state.imgSizes, 24);
  downloadText(`${state.model.meta.name}_ske.json`, JSON.stringify(db, null, 2));
  status(`exported DragonBones 5.5 subset (${state.model.meta.name}_ske.json)`);
};
jsonEl.onchange = () => {
  try {
    const raw = JSON.parse(jsonEl.value);
    const next = normalizeProject(raw, state.model.meta.name);
    mark("json" + Math.random());
    if (next.assets) {
      const assets = next.assets;
      delete next.assets;
      activateModel({ id: state.recordId, model: next, assets, dirHandle: state.dirHandle, saveToDb: true });
    } else {
      state.model = next;
      recomputeRest();
      rebuildModelUI(true);
      scheduleSave(true);
    }
    status("JSON imported");
  } catch (e) {
    status("bad JSON: " + e.message);
  }
};

// Toolbar buttons
function toggleSide() {
  document.body.classList.toggle("collapsed");
  stage.resize();
  timeline.resize();
}
$("bSide").onclick = toggleSide;
$("bUndo").onclick = undo;
$("bRedo").onclick = redo;
$("bPrev").onclick = () => stepKey(-1);
$("bNext").onclick = () => stepKey(1);
$("bPlay").onclick = togglePlay;
$("bSlow").onclick = () => {
  const v = state.speed < 0.99 ? 1 : 0.25;
  $("speed").value = v;
  $("speed").oninput();
};
$("bAdd").onclick = () => addOrSelectKeyAt(curU());
$("tRotate").onclick = () => {
  state.tool = "rotate";
  needDraw();
};
$("tMove").onclick = () => {
  state.tool = "move";
  needDraw();
};
$("tScale").onclick = () => {
  state.tool = "scale";
  needDraw();
};
$("tPan").onclick = () => {
  state.tool = "pan";
  needDraw();
};
$("bZIn").onclick = () => stage.zoomAt(1.25);
$("bZOut").onclick = () => stage.zoomAt(1 / 1.25);
$("bFit").onclick = () => stage.zoomFit();
$("bFocus").onclick = () => stage.focusBone();
$("bFixSpin").onclick = () => fixSpin([selBone()]);
$("bFixAll").onclick = () => fixSpin(Object.keys(state.model.bones));
$("bPiv").onclick = () => {
  state.showPivots = !state.showPivots;
  needDraw();
};

// Wave 3 controls: 2-Bone IK, Floor Pin, Discrete FPS, Scale Guide, Dope Sheet, Cross-Clip Pose Pull
function toggleIk() {
  state.ik = !state.ik;
  status(state.ik ? "2-Bone IK ON — drag any limb segment to solve knee/elbow" : "2-Bone IK OFF (FK mode)");
  needDraw();
}
function pinFootToFloor() {
  const A = state.model.anims[state.curAnim];
  if (!A || !A.keys) return status("physics clip: no keyframes");
  const curK = selKey();
  const sampleBones = curK
    ? keyPose(state.model, curK).bones
    : samplePose(state.model, state.curAnim, state.t).bones;
  const dy = computeFloorPinDeltaY(state.model, sampleBones, state.floor, state.imgSizes);
  if (Math.abs(dy) < 0.05) return status("already aligned to floor");
  mark("floorPin" + Math.random());
  const k = editKey();
  if (!k) return;
  const actualDy = computeFloorPinDeltaY(state.model, keyPose(state.model, k).bones, state.floor, state.imgSizes);
  setCh(k, "root", "y", chan(k.p, "root", "y") + actualDy);
  scheduleSave(true);
  syncEditor(true);
  status(`floor pin: adjusted root.y by ${actualDy > 0 ? "+" : ""}${actualDy.toFixed(1)}px`);
}
$("bIkBar").onclick = toggleIk;
$("bIkFlip").onclick = () => {
  state.ikFlip = !state.ikFlip;
  status(state.ikFlip ? "IK bend direction flipped" : "IK bend direction default");
  needDraw();
};
$("bFloorPin").onclick = pinFootToFloor;
$("previewFps").onchange = () => {
  state.previewFps = +$("previewFps").value || 0;
  needDraw();
};
$("scaleRef").onchange = () => {
  state.scaleRef = $("scaleRef").checked;
  needDraw();
};
let prevTlH = null;
$("kDope").onchange = () => {
  state.dopeSheet = $("kDope").checked;
  const rootStyle = document.documentElement.style;
  if (state.dopeSheet) {
    const curH = $("tlWrap").getBoundingClientRect().height;
    prevTlH = rootStyle.getPropertyValue("--tl-h") || `${Math.round(curH)}px`;
    if (curH < 176) rootStyle.setProperty("--tl-h", "176px");
  } else {
    rootStyle.setProperty("--tl-h", prevTlH || "58px");
  }
  stage.resize();
  timeline.resize();
  needDraw();
};
$("bPullPose").onclick = () => {
  const curA = state.model.anims[state.curAnim];
  if (!curA || !curA.keys) return status("physics clip: switch to a keyframed clip first");
  const keyClips = animNames().filter(n => state.model.anims[n]?.keys?.length);
  if (!keyClips.length) return status("no keyframed clips available");
  const curIdx = keyClips.indexOf(state.curAnim);
  const suggestClip = keyClips[(curIdx - 1 + keyClips.length) % keyClips.length];
  const raw = prompt(
    `Pull pose from clip:end or clip:start (or clip:#index)\nAvailable: ${keyClips.join(", ")}`,
    `${suggestClip}:end`
  );
  if (!raw) return;
  const [clipName, which = "end"] = raw.trim().split(":");
  const srcA = state.model.anims[clipName];
  if (!srcA || !srcA.keys?.length) return status(`clip "${clipName}" has no keyframes`);
  let srcKey;
  if (which === "start") srcKey = srcA.keys[0];
  else if (which === "end") srcKey = srcA.keys[srcA.keys.length - 1];
  else {
    const idx = parseInt(which.replace(/^#/, ""), 10);
    srcKey = Number.isInteger(idx) && srcA.keys[idx] ? srcA.keys[idx] : srcA.keys[srcA.keys.length - 1];
  }
  mark("pullPose" + Math.random());
  const k = editKey();
  if (!k) return;
  k.p = clone(srcKey.p);
  loopSync(k);
  scheduleSave(true);
  syncEditor(true);
  status(`pulled pose from ${clipName}:${which}`);
};

function updateBar() {
  const A = state.model.anims[state.curAnim];
  const b = selBone();
  $("bPlay").innerHTML = state.paused || state.edit ? "&#9654; play" : "&#10074;&#10074; pause";
  for (const [id, m] of [["tRotate", "rotate"], ["tMove", "move"], ["tScale", "scale"], ["tPan", "pan"]]) {
    $(id).classList.toggle("on", state.tool === m);
  }
  $("bPiv").classList.toggle("on", state.showPivots);
  $("bIsolateBar").classList.toggle("on", state.isolate);
  $("bIsolateSide").classList.toggle("on", state.isolate);
  $("bIkBar").classList.toggle("on", state.ik);
  $("bIkFlip").classList.toggle("on", state.ikFlip);
  $("bIkFlip").disabled = !state.ik;
  $("bFloorPin").disabled = !A || !A.keys;
  $("bSlow").classList.toggle("on", state.speed < 0.99);
  $("bSlow").textContent = state.speed < 0.99 ? `slow ${state.speed.toFixed(2)}x` : "slow";
  const sp = A && A.keys && b ? spinsOf(state.model, state.curAnim, b) : [];
  const w = sp.length ? `\u26a0 ${b} turns ${sp.map(([i, j, d]) => `${Math.round(d)}\u00b0 (${i}\u2192${j})`).join(", ")}` : "";
  if ($("spinWarn").textContent !== w) $("spinWarn").textContent = w;
  $("bUndo").disabled = !UNDO.length;
  $("bRedo").disabled = !REDO.length;
}

// Keyboard shortcuts
addEventListener("keydown", e => {
  if (!uploadModal.hidden) {
    if (e.key === "Escape") closeUploadModal();
    return;
  }
  if (e.key === "Escape" && stage.isCalibrating()) {
    stage.cancelCalibrate();
    syncWeaponFields();
    status("calibration cancelled");
    return;
  }
  const tg = e.target;
  if (tg.tagName === "TEXTAREA" || (tg.tagName === "INPUT" && tg.type !== "checkbox" && tg.type !== "range")) return;
  const k = e.key;
  const ctl = e.ctrlKey || e.metaKey;
  if (ctl && (k === "z" || k === "Z")) {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
    return;
  }
  if (ctl && (k === "y" || k === "Y")) {
    e.preventDefault();
    redo();
    return;
  }
  if (ctl && (k === "s" || k === "S")) {
    e.preventDefault();
    $("bSaveLocal").click();
    return;
  }
  if (ctl || e.altKey) return;
  let used = true;
  const i = +k;
  const list = animNames();
  if (i >= 1 && i <= 9 && list[i - 1]) play(list[i - 1]);
  else if (k === "p" || k === "P") {
    state.showPivots = !state.showPivots;
    needDraw();
  } else if (k === "e" || k === "E") {
    editEl.checked = !editEl.checked;
    editEl.onchange();
  } else if (k === "s" || k === "S") $("bSlow").onclick();
  else if (k === "r" || k === "R") {
    state.tool = "rotate";
    needDraw();
  } else if (k === "m" || k === "M") {
    state.tool = "move";
    needDraw();
  } else if (k === "k" || k === "K") {
    state.tool = "scale";
    needDraw();
  } else if (k === "v" || k === "V") {
    state.tool = "pan";
    needDraw();
  } else if (k === "[") zStep(-1);
  else if (k === "]") zStep(1);
  else if (k === "u" || k === "U") toggleDetachSelected();
  else if (k === "i" || k === "I") toggleIsolate();
  else if (k === "j" || k === "J") toggleIk();
  else if (k === "g" || k === "G") pinFootToFloor();
  else if (k === "\\") toggleSide();
  else if (k === " ") togglePlay();
  else if (k === "a" || k === "A") nudgeR(e.shiftKey ? -5 : -1);
  else if (k === "d" || k === "D") nudgeR(e.shiftKey ? 5 : 1);
  else if (k === "+" || k === "=") stage.zoomAt(1.25);
  else if (k === "-" || k === "_") stage.zoomAt(1 / 1.25);
  else if (k === "0") stage.zoomFit();
  else if (k === "f" || k === "F") stage.focusBone();
  else if (k === ",") stepKey(-1);
  else if (k === ".") stepKey(1);
  else used = false;
  if (used) e.preventDefault();
});

// ---------------------------------------------------------------------------
// On-demand Render Loop (0% idle CPU) & Boot
// ---------------------------------------------------------------------------
function frame(now) {
  rafId = 0;
  const dt = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000)) * state.speed;
  lastFrame = now;
  const A = state.model.anims[state.curAnim];
  const playing = !state.edit && !state.paused && !!A;
  if (playing) {
    state.t += dt;
    if (state.blendT < 1) state.blendT = Math.min(1, state.blendT + dt / 0.12);
    if (A.loop && A.dur > 0) {
      state.t = ((state.t % A.dur) + A.dur) % A.dur;
    } else if (!A.loop && state.t >= A.dur) {
      state.t = A.dur;
      state.paused = true;
    }
    syncScrub();
    state.dirty = true;
  }
  if (state.dirty) {
    state.dirty = false;
    stage.draw();
    timeline.draw();
    updateBar();
  }
  if (state.dirty || (!state.edit && !state.paused && !!A)) {
    rafId = requestAnimationFrame(frame);
  }
}

async function boot() {
  stage.resize();
  timeline.resize();
  const qSample = new URLSearchParams(location.search).get("sample");
  if (qSample) {
    try {
      await loadBuiltInSample(qSample);
      needDraw();
      return;
    } catch {
      // fall through
    }
  }
  try {
    const saved = await listModels();
    if (saved.length) {
      const rec = await getModelRecord(saved[0].id);
      if (rec) {
        await activateModel({ id: rec.id, model: rec.model, assets: rec.assets, saveToDb: false });
        status(`restored "${rec.name}" from browser library`);
        needDraw();
        return;
      }
    }
  } catch {
    // fallback to built-in sample
  }
  try {
    await loadBuiltInSample("skeleton-boss");
    needDraw();
    return;
  } catch {
    // fallback to procedural dummy (e.g. file:// without HTTP)
  }
  await activateModel({
    id: null,
    model: createStarterProject(),
    assets: renderStarterAssets(),
    saveToDb: false,
  });
  status('ready — click "+ upload" or drop PNGs / Parts Sheet / rig.json onto canvas');
  needDraw();
}

// ---------------------------------------------------------------------------
// Draggable UI Splitters (sidebar width & timeline height, persisted locally)
// ---------------------------------------------------------------------------
(function initSplitters() {
  const UI_LS = "cutoutRigger.uiSize";
  const applyUiSize = (sideW, tlH) => {
    if (sideW) document.documentElement.style.setProperty("--side-w", `${sideW}px`);
    if (tlH) document.documentElement.style.setProperty("--tl-h", `${tlH}px`);
  };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(UI_LS) || "{}"); } catch {}
  applyUiSize(saved.sideW, saved.tlH);

  const saveUi = () => {
    try { localStorage.setItem(UI_LS, JSON.stringify(saved)); } catch {}
  };

  const sideSp = $("sideSplitter");
  if (sideSp) {
    sideSp.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      e.preventDefault();
      sideSp.setPointerCapture(e.pointerId);
      sideSp.classList.add("dragging");
      document.body.classList.add("resizing-v");
      const startX = e.clientX;
      const startW = $("side").getBoundingClientRect().width;
      const onMove = ev => {
        const w = Math.round(Math.min(580, Math.max(220, startW + (ev.clientX - startX))));
        saved.sideW = w;
        applyUiSize(w, null);
      };
      const onUp = () => {
        sideSp.classList.remove("dragging");
        document.body.classList.remove("resizing-v");
        sideSp.removeEventListener("pointermove", onMove);
        sideSp.removeEventListener("pointerup", onUp);
        sideSp.removeEventListener("pointercancel", onUp);
        saveUi();
      };
      sideSp.addEventListener("pointermove", onMove);
      sideSp.addEventListener("pointerup", onUp);
      sideSp.addEventListener("pointercancel", onUp);
    });
  }

  const tlSp = $("tlSplitter");
  if (tlSp) {
    tlSp.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      e.preventDefault();
      tlSp.setPointerCapture(e.pointerId);
      tlSp.classList.add("dragging");
      document.body.classList.add("resizing-h");
      const startY = e.clientY;
      const startH = $("tlWrap").getBoundingClientRect().height;
      const onMove = ev => {
        const h = Math.round(Math.min(320, Math.max(44, startH - (ev.clientY - startY))));
        saved.tlH = h;
        applyUiSize(null, h);
      };
      const onUp = () => {
        tlSp.classList.remove("dragging");
        document.body.classList.remove("resizing-h");
        tlSp.removeEventListener("pointermove", onMove);
        tlSp.removeEventListener("pointerup", onUp);
        tlSp.removeEventListener("pointercancel", onUp);
        saveUi();
      };
      tlSp.addEventListener("pointermove", onMove);
      tlSp.addEventListener("pointerup", onUp);
      tlSp.addEventListener("pointercancel", onUp);
    });
  }
})();

// ---------------------------------------------------------------------------
// Local-only AI Assist (Ollama / LM Studio / BYOK — sessionStorage key only)
// ---------------------------------------------------------------------------
(function initAiAssist() {
  const AI_CFG_LS = "cutoutRigger.aiCfg";
  const AI_KEY_SS = "cutoutRigger.aiKey";
  const presetEl = $("aiPreset");
  const urlEl = $("aiBaseUrl");
  const modelEl = $("aiModel");
  const keyEl = $("aiKey");
  const taskEl = $("aiTask");
  const promptEl = $("aiPrompt");
  const runBtn = $("bAiRun");
  const stEl = $("aiStatus");

  try {
    const cfg = JSON.parse(localStorage.getItem(AI_CFG_LS) || "{}");
    if (cfg.preset && AI_PRESETS[cfg.preset]) presetEl.value = cfg.preset;
    if (cfg.baseUrl) urlEl.value = cfg.baseUrl;
    if (cfg.model) modelEl.value = cfg.model;
    keyEl.value = sessionStorage.getItem(AI_KEY_SS) || "";
  } catch {}

  const saveCfg = () => {
    try {
      localStorage.setItem(AI_CFG_LS, JSON.stringify({
        preset: presetEl.value,
        baseUrl: urlEl.value.trim(),
        model: modelEl.value.trim(),
      }));
      if (keyEl.value) sessionStorage.setItem(AI_KEY_SS, keyEl.value);
      else sessionStorage.removeItem(AI_KEY_SS);
    } catch {}
  };

  presetEl.onchange = () => {
    const p = AI_PRESETS[presetEl.value];
    if (p) {
      urlEl.value = p.baseUrl;
      modelEl.value = p.model;
      saveCfg();
    }
  };
  urlEl.onchange = modelEl.onchange = keyEl.onchange = saveCfg;

  runBtn.onclick = async () => {
    saveCfg();
    runBtn.disabled = true;
    stEl.textContent = "contacting local AI...";
    try {
      const res = await runLocalAiAssist({
        baseUrl: urlEl.value,
        modelName: modelEl.value,
        apiKey: keyEl.value,
        task: taskEl.value,
        prompt: promptEl.value.trim(),
        model: state.model,
        imgSizes: state.imgSizes,
        curAnim: state.curAnim,
      });
      mark("ai_" + taskEl.value + "_" + Math.random());
      if (res.kind === "hierarchy") {
        const Wrest = worldMatrices(state.model, {});
        for (const u of res.updates) {
          const b = state.model.bones[u.bone];
          if (!b) continue;
          if (u.parent && u.parent !== b.parent && state.model.bones[u.parent]) {
            const loc = localChannelsFromWorld(Wrest[u.parent] || ID, Wrest[u.bone], b);
            b.parent = u.parent;
            b.pos = [+(b.pos[0] + loc.x).toFixed(1), +(b.pos[1] + loc.y).toFixed(1)];
            b.rest.r = +(b.rest.r + loc.r).toFixed(2);
            b.rest.s = +(b.rest.s * loc.s).toFixed(3);
          }
          if (u.z !== undefined) b.z = u.z;
          if (u.flip !== undefined) {
            if (u.flip) b.flip = true; else delete b.flip;
          }
        }
        state.model.groups = inferGroups(state.model.bones);
        recomputeRest();
        rebuildModelUI(true);
        scheduleSave(true);
        stEl.textContent = `applied ${res.updates.length} bone update(s) (ctrl+Z to undo)`;
      } else {
        let clipName = res.name;
        if (!res.replace && state.model.anims[clipName]) {
          let c = 2;
          while (state.model.anims[`${clipName}_${c}`]) c++;
          clipName = `${clipName}_${c}`;
        }
        state.model.anims[clipName] = res.clip;
        scheduleSave(true);
        rebuildModelUI(true);
        play(clipName);
        stEl.textContent = `applied clip "${clipName}" (${res.clip.keys.length} keys · ctrl+Z to undo)`;
      }
      status(stEl.textContent);
    } catch (err) {
      stEl.textContent = "AI error: " + err.message;
    } finally {
      runBtn.disabled = false;
    }
  };
})();

boot();
