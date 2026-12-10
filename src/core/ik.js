// Pure 2D 2-bone analytic IK, stepped playback quantization, and floor-pin helper (zero DOM)

import { isSep, childrenOf, worldMatrices, computeBounds, imageBones } from "./pose.js";

const BODY_ANCHOR_RE = /^(root|pelvis|torso|chest|body|hip|waist)$/i;

function cleanNum(v, digits = 2) {
  const n = +v.toFixed(digits);
  return n === 0 ? 0 : n;
}

function wrapDeg(deg) {
  let d = (((deg + 180) % 360) + 360) % 360 - 180;
  return cleanNum(d, 2);
}

export function quantizeTime(t, fps, dur, loop) {
  if (!fps || fps <= 0 || !Number.isFinite(t)) return t;
  const hasDur = Number.isFinite(dur) && dur >= 0;
  if (loop && hasDur && dur > 0) {
    const wt = ((t % dur) + dur) % dur;
    return Math.floor(wt * fps) / fps;
  }
  const ct = hasDur ? Math.min(dur, Math.max(0, t)) : Math.max(0, t);
  const q = Math.floor(ct * fps) / fps;
  return hasDur ? Math.min(dur, q) : q;
}

export function getChainForBone(model, boneName, W, imgSizes, poseBones = null) {
  if (!model || !model.bones || !boneName || boneName === "root" || !model.bones[boneName]) {
    return null;
  }
  if (hasDetachedAncestor(model, poseBones, boneName)) return null;

  const b = model.bones[boneName];
  const pName = b.parent;
  const p = pName ? model.bones[pName] : null;
  const gpName = p ? p.parent : null;
  const gp = gpName ? model.bones[gpName] : null;

  // Case 1: 3-link limb where boneName is an end-effector (e.g., footL, sword, shield)
  if (
    p &&
    gp &&
    !BODY_ANCHOR_RE.test(gpName) &&
    !isSep(model, poseBones, pName) &&
    !isSep(model, poseBones, gpName)
  ) {
    return {
      upper: gpName,
      mid: pName,
      tip: boneName,
      endLocal: b.pivot.slice(),
    };
  }

  // Case 2: 2-link limb where boneName is the lower segment (e.g., shinR, forearmL)
  if (p && !BODY_ANCHOR_RE.test(pName) && !isSep(model, poseBones, pName)) {
    const directChild = childrenOf(model, boneName).find(c => !isSep(model, poseBones, c));
    let endLocal;
    if (directChild) {
      endLocal = model.bones[directChild].pos.slice();
    } else if (imgSizes?.[b.img]) {
      const [iw, ih] = imgSizes[b.img];
      const distalY = b.pivot[1] > ih * 0.5 ? ih * 0.1 : ih * 0.9;
      endLocal = [iw * 0.5, distalY];
    } else {
      endLocal = [b.pivot[0], b.pivot[1] + 100];
    }
    return {
      upper: pName,
      mid: boneName,
      tip: boneName,
      endLocal,
    };
  }

  return null;
}

export function solveTwoBoneIK(upperPos, midPos, endPos, targetPos, { flipBend = false } = {}) {
  const L1 = Math.hypot(midPos[0] - upperPos[0], midPos[1] - upperPos[1]);
  const L2 = Math.hypot(endPos[0] - midPos[0], endPos[1] - midPos[1]);
  const tx = targetPos[0] - upperPos[0];
  const ty = targetPos[1] - upperPos[1];
  const rawD = Math.hypot(tx, ty);
  if (!Number.isFinite(L1) || !Number.isFinite(L2) || !Number.isFinite(rawD) || L1 < 1e-3 || L2 < 1e-3) {
    return { dUpperDeg: 0, dMidDeg: 0 };
  }

  const curA1 = Math.atan2(midPos[1] - upperPos[1], midPos[0] - upperPos[0]);
  const curA2 = Math.atan2(endPos[1] - midPos[1], endPos[0] - midPos[0]);
  const curRel = curA2 - curA1;

  const d = Math.min(L1 + L2 - 1e-3, Math.max(Math.abs(L1 - L2) + 1e-3, rawD));
  const baseAng = Math.atan2(ty, tx);

  const cosA = Math.min(1, Math.max(-1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d)));
  const cosB = Math.min(1, Math.max(-1, (L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2)));
  const angA = Math.acos(cosA);
  const angB = Math.acos(cosB);

  const sign = flipBend ? -1 : 1;
  const desA1 = baseAng - sign * angA;
  const desA2 = desA1 + sign * (Math.PI - angB);

  const dUpperDeg = wrapDeg(((desA1 - curA1) * 180) / Math.PI);
  const dMidDeg = wrapDeg(((desA2 - desA1 - curRel) * 180) / Math.PI);

  return { dUpperDeg, dMidDeg };
}

function hasDetachedAncestor(model, poseBones, name) {
  let cur = name;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (isSep(model, poseBones, cur)) return true;
    seen.add(cur);
    cur = model.bones[cur]?.parent || null;
  }
  return false;
}

export function computeFloorPinDeltaY(model, poseBones, floor, imgSizes, targetBones = null) {
  if (!model || !model.bones || !Number.isFinite(floor)) return 0;
  const pb = poseBones || {};
  const W = worldMatrices(model, pb);
  const filterAttachedImg = list =>
    Array.isArray(list)
      ? list.filter(n => model.bones[n]?.img && !hasDetachedAncestor(model, pb, n))
      : [];

  let list = filterAttachedImg(targetBones);
  if (!list.length) list = filterAttachedImg(model.meta?.floorBones);
  if (!list.length) list = filterAttachedImg(imageBones(model));
  if (!list.length) return 0;

  const bnd = computeBounds(W, list, imgSizes || {}, model);
  const dy = floor - bnd.y1;
  return Number.isFinite(dy) ? cleanNum(dy, 2) : 0;
}
