// Engine-ready exporters: spritesheet layout/renderer, compact runtime JSON, and DragonBones 5.5 JSON (zero dependencies)

import { ID, localChannelsFromWorld } from "../core/math.js";
import { isSep, worldMatrices, keyPose } from "../core/pose.js";

function cleanNum(v, digits = 2) {
  const n = +Number(v).toFixed(digits);
  return n === 0 ? 0 : n;
}

function easeToDragonBonesTween(ease) {
  switch (ease) {
    case "inQuad":
      return -1;
    case "outQuad":
    case "outCubic":
    case "outBack":
    case "back":
      return 1;
    case "inOutSine":
    case "inOutCubic":
    case "easeInOut":
      return 2;
    default:
      return 0;
  }
}

function topoSortBones(bones) {
  const names = Object.keys(bones || {});
  const ordered = [];
  const visited = new Set();
  const visiting = new Set();

  const visit = name => {
    if (visited.has(name) || visiting.has(name) || !bones[name]) return;
    visiting.add(name);
    const parent = bones[name].parent;
    if (parent && bones[parent]) visit(parent);
    visiting.delete(name);
    visited.add(name);
    ordered.push(name);
  };

  if (bones && bones.root) visit("root");
  for (const name of names) visit(name);
  return ordered;
}

export function computeSheetLayout(frameCount, frameSize, layout = "strip") {
  const count = Math.max(1, Math.floor(Number.isFinite(+frameCount) ? +frameCount : 1));
  const sz = Math.max(32, Math.floor(Number.isFinite(+frameSize) ? +frameSize : 32));
  const isGrid = layout === "grid";
  const cols = isGrid ? Math.ceil(Math.sqrt(count)) : count;
  const rows = isGrid ? Math.ceil(count / cols) : 1;
  const rects = [];

  for (let i = 0; i < count; i++) {
    rects.push({
      index: i,
      x: (i % cols) * sz,
      y: Math.floor(i / cols) * sz,
      w: sz,
      h: sz,
    });
  }

  return {
    cols,
    rows,
    width: cols * sz,
    height: rows * sz,
    rects,
  };
}

export function buildRuntimeJson(model) {
  const bonesIn = model?.bones || {};
  const animsIn = model?.anims || {};
  const bones = {};

  for (const [name, b] of Object.entries(bonesIn)) {
    if (!b || typeof b !== "object") continue;
    const entry = {
      parent: b.parent ?? null,
      img: b.img ?? null,
      pivot: Array.isArray(b.pivot) ? [cleanNum(b.pivot[0] || 0), cleanNum(b.pivot[1] || 0)] : [0, 0],
      pos: Array.isArray(b.pos) ? [cleanNum(b.pos[0] || 0), cleanNum(b.pos[1] || 0)] : [0, 0],
      rest: {
        r: b.rest && Number.isFinite(+b.rest.r) ? cleanNum(+b.rest.r) : 0,
        s: b.rest && Number.isFinite(+b.rest.s) && +b.rest.s > 0 ? cleanNum(+b.rest.s, 3) : 1,
      },
      z: Number.isFinite(+b.z) ? +b.z : 0,
    };
    if (b.flip) entry.flip = true;
    if (b.sep) entry.sep = true;
    bones[name] = entry;
  }

  const anims = {};
  for (const [animName, A] of Object.entries(animsIn)) {
    if (!A || typeof A !== "object") continue;
    const dur = Number.isFinite(+A.dur) && +A.dur > 0 ? +A.dur : 1;
    const loop = !!A.loop;

    if (A.physics) {
      const animOut = { dur, loop, physics: true };
      if (A.physicsConfig && typeof A.physicsConfig === "object") {
        animOut.physicsConfig = { ...A.physicsConfig };
      }
      anims[animName] = animOut;
      continue;
    }

    const keys = (Array.isArray(A.keys) ? A.keys : []).map(k => {
      const cleanP = {};
      for (const [bn, ch] of Object.entries(k?.p || {})) {
        if (!ch || typeof ch !== "object") continue;
        const e = {};
        if (ch.r !== undefined && +ch.r !== 0) e.r = cleanNum(+ch.r);
        if (ch.x !== undefined && +ch.x !== 0) e.x = cleanNum(+ch.x);
        if (ch.y !== undefined && +ch.y !== 0) e.y = cleanNum(+ch.y);
        if (ch.s !== undefined && +ch.s !== 1) e.s = cleanNum(+ch.s, 3);
        if (ch.z !== undefined) e.z = +ch.z;
        if (ch.sep !== undefined) {
          const restSep = !!bonesIn[bn]?.sep;
          if (ch.sep || restSep) e.sep = ch.sep ? 1 : 0;
        }
        if (ch.hide) e.hide = 1;
        if (Object.keys(e).length > 0) cleanP[bn] = e;
      }

      const keyOut = { u: cleanNum(Number.isFinite(+k?.u) ? +k.u : 0, 4), p: cleanP };
      if (k?.ease && k.ease !== "linear") keyOut.ease = k.ease;
      if (k?.tint) keyOut.tint = k.tint;
      return keyOut;
    });

    anims[animName] = { dur, loop, keys };
  }

  return {
    format: "cutout-runtime-v1",
    name: model?.meta?.name || "model",
    floorBones: Array.isArray(model?.meta?.floorBones) ? model.meta.floorBones.slice() : [],
    bones,
    anims,
  };
}

export function buildDragonBonesJson(model, imgSizes = {}, frameRate = 24) {
  const fps = Number.isFinite(+frameRate) && +frameRate > 0 ? Math.round(+frameRate) : 24;
  const name = model?.meta?.name || "model";
  const bonesIn = model?.bones || {};
  const orderedNames = topoSortBones(bonesIn);

  const bone = orderedNames.map(bn => {
    const b = bonesIn[bn];
    const parentBone = b.parent && bonesIn[b.parent] ? bonesIn[b.parent] : null;
    const tx = cleanNum((b.pos?.[0] || 0) - (parentBone?.pivot?.[0] || 0));
    const ty = cleanNum((b.pos?.[1] || 0) - (parentBone?.pivot?.[1] || 0));
    const r = cleanNum(b.rest?.r || 0);
    const s = cleanNum(b.rest?.s || 1, 3);

    const entry = {
      name: bn,
      transform: { x: tx, y: ty, skX: r, skY: r, scX: s, scY: s },
    };
    if (parentBone) entry.parent = b.parent;
    return entry;
  });

  const imgBoneNames = Object.keys(bonesIn)
    .filter(bn => bonesIn[bn] && bonesIn[bn].img)
    .sort((a, b) => (bonesIn[a].z || 0) - (bonesIn[b].z || 0));

  const slot = imgBoneNames.map(bn => ({
    name: bn,
    parent: bn,
    displayIndex: 0,
  }));

  const skinSlots = imgBoneNames.map(bn => {
    const b = bonesIn[bn];
    const [w, h] = imgSizes?.[b.img] || [0, 0];
    const pivot = Array.isArray(b.pivot) ? b.pivot : [0, 0];
    const displayTransform = {
      x: cleanNum(w / 2 - (pivot[0] || 0)),
      y: cleanNum(h / 2 - (pivot[1] || 0)),
    };
    if (b.flip) displayTransform.scX = -1;
    return {
      name: bn,
      display: [
        {
          name: b.img,
          path: b.img,
          transform: displayTransform,
        },
      ],
    };
  });

  const skin = [{ name: "default", slot: skinSlots }];

  const animation = [];
  for (const [animName, A] of Object.entries(model?.anims || {})) {
    if (!A || A.physics || !Array.isArray(A.keys) || !A.keys.length) continue;
    const dur = Number.isFinite(+A.dur) && +A.dur > 0 ? +A.dur : 1;
    const totalFrames = Math.max(1, Math.round(dur * fps));
    const playTimes = A.loop ? 0 : 1;
    const keys = A.keys.slice().sort((a, b) => (a.u || 0) - (b.u || 0));
    const frameIndices = keys.map(k => Math.round((Number.isFinite(+k.u) ? +k.u : 0) * totalFrames));

    const touchedBones = new Set();
    for (const k of keys) {
      for (const bn of Object.keys(k?.p || {})) {
        if (bonesIn[bn]) touchedBones.add(bn);
      }
    }

    const boneTimelines = [];
    for (const bn of orderedNames) {
      if (!touchedBones.has(bn)) continue;
      const translateFrame = [];
      const rotateFrame = [];
      const scaleFrame = [];

      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        let ch = k?.p?.[bn] || {};
        const boneObj = bonesIn[bn];
        if (isSep(model, k?.p, bn) && boneObj?.parent && bonesIn[boneObj.parent]) {
          const Wk = worldMatrices(model, keyPose(model, k).bones);
          const Wp = Wk[boneObj.parent] || ID;
          const Wb = Wk[bn] || ID;
          ch = localChannelsFromWorld(Wp, Wb, boneObj);
        }
        const frameDur = i < keys.length - 1 ? Math.max(0, frameIndices[i + 1] - frameIndices[i]) : 0;
        const tweenEasing = i < keys.length - 1 ? easeToDragonBonesTween(keys[i + 1]?.ease) : 0;

        translateFrame.push({
          duration: frameDur,
          tweenEasing,
          x: cleanNum(ch.x || 0),
          y: cleanNum(ch.y || 0),
        });
        rotateFrame.push({
          duration: frameDur,
          tweenEasing,
          rotate: cleanNum(ch.r || 0),
        });
        const sc = ch.s !== undefined && Number.isFinite(+ch.s) ? cleanNum(+ch.s, 3) : 1;
        scaleFrame.push({
          duration: frameDur,
          tweenEasing,
          x: sc,
          y: sc,
        });
      }

      boneTimelines.push({
        name: bn,
        translateFrame,
        rotateFrame,
        scaleFrame,
      });
    }

    animation.push({
      name: animName,
      duration: totalFrames,
      playTimes,
      bone: boneTimelines,
    });
  }

  return {
    frameRate: fps,
    name,
    version: "5.5",
    compatibleVersion: "5.5",
    armature: [
      {
        type: "Armature",
        frameRate: fps,
        name,
        bone,
        slot,
        skin,
        animation,
      },
    ],
  };
}

export function renderSpritesheet({
  model,
  animName,
  frameCount = 8,
  frameSize = 512,
  layout = "strip",
  drawFrameToCanvas,
}) {
  if (typeof drawFrameToCanvas !== "function") {
    throw new Error("drawFrameToCanvas callback is required");
  }
  const A = model?.anims?.[animName];
  if (!A) {
    throw new Error(`Unknown animation "${animName}"`);
  }
  const dur = Number.isFinite(+A.dur) && +A.dur > 0 ? +A.dur : 1;
  const loop = !!A.loop;
  const resolvedLayout = layout === "grid" ? "grid" : "strip";
  const { width, height, rects } = computeSheetLayout(frameCount, frameSize, resolvedLayout);
  if (width > 16384 || height > 16384 || width * height > 67108864) {
    throw new Error(
      `Spritesheet ${width}x${height} exceeds browser canvas limits (max 16384px / 67M px) — switch to Grid layout or reduce frames/px`
    );
  }
  const count = rects.length;
  const sz = rects[0].w;

  const sheet = document.createElement("canvas");
  sheet.width = width;
  sheet.height = height;
  const sctx = sheet.getContext("2d");

  const frameCanvas = document.createElement("canvas");
  frameCanvas.width = sz;
  frameCanvas.height = sz;
  const octx = frameCanvas.getContext("2d");

  const frames = [];
  for (let i = 0; i < count; i++) {
    const u = loop ? i / count : (count > 1 ? i / (count - 1) : 0);
    const t = cleanNum(u * dur, 4);
    octx.clearRect(0, 0, sz, sz);
    drawFrameToCanvas(octx, animName, t, sz);
    const r = rects[i];
    sctx.drawImage(frameCanvas, r.x, r.y);
    frames.push({
      index: i,
      t,
      u: cleanNum(u, 4),
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
    });
  }

  const dataUrl = sheet.toDataURL("image/png");
  const meta = {
    format: "cutout-spritesheet-v1",
    name: model?.meta?.name || "model",
    anim: animName,
    dur,
    loop,
    frameCount: count,
    frameSize: sz,
    layout: resolvedLayout,
    width,
    height,
    frames,
  };
  return { dataUrl, meta };
}
