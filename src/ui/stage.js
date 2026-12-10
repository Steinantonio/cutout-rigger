// Interactive 2D cutout rigging & animation stage canvas (zero dependencies)

import {
  ID,
  mul,
  apply,
  invLin,
  nearEquiv,
  boneWorldTRS,
  localChannelsFromWorld,
} from "../core/math.js";
import { CH } from "../core/schema.js";
import {
  chan,
  isSep,
  imageBones,
  childrenOf,
  flipM,
  worldMatrices,
  keyPose,
  getPose,
  spreadOffsetForBone,
  neighbourR,
  boneFxFilter,
} from "../core/pose.js";
import { quantizeTime, getChainForBone, solveTwoBoneIK } from "../core/ik.js";

const ALPHA_SCALE = 0.25;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 12;
const PIVOT_HIT_R = 10;
const DRAG_THRESHOLD = 2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const isViewHidden = (vf, name) => {
  if (!vf) return false;
  return vf instanceof Set ? vf.has(name) : !!vf[name];
};

function blendPoses(model, a, b, t) {
  if (!a || t === undefined || t === null || t >= 1) return b;
  if (t <= 0) return a;
  if (a.world || b.world) return b;
  const e = t * t * (3 - 2 * t);
  const bones = {};
  const z = {};
  const hide = {};
  let W0 = null;
  let W1 = null;

  for (const n in model.bones) {
    const ba = a.bones?.[n];
    const bb = b.bones?.[n];
    if (!ba || !bb) {
      bones[n] = bb || ba || { r: 0, x: 0, y: 0, s: 1 };
    } else {
      const s0 = !!ba.sep;
      const s1 = !!bb.sep;
      if (s0 !== s1) {
        if (!W0) {
          W0 = worldMatrices(model, a.bones);
          W1 = worldMatrices(model, b.bones);
        }
        const bone = model.bones[n];
        const t0 = boneWorldTRS(W0[n], bone);
        const t1 = boneWorldTRS(W1[n], bone);
        const wr1 = nearEquiv(t1.wr, t0.wr);
        const wx = t0.wx + (t1.wx - t0.wx) * e;
        const wy = t0.wy + (t1.wy - t0.wy) * e;
        const wr = t0.wr + (wr1 - t0.wr) * e;
        const ws = t0.ws + (t1.ws - t0.ws) * e;
        bones[n] = {
          sep: 1,
          x: wx - bone.pos[0],
          y: wy - bone.pos[1],
          r: wr - bone.rest.r,
          s: ws / (bone.rest.s || 1),
        };
      } else {
        const out = {};
        for (const c of CH) {
          const v0 = ba[c] ?? (c === "s" ? 1 : 0);
          let v1 = bb[c] ?? (c === "s" ? 1 : 0);
          if (c === "r") v1 = nearEquiv(v1, v0);
          out[c] = v0 + (v1 - v0) * e;
        }
        if (s0) out.sep = 1;
        bones[n] = out;
      }
    }
    const defZ = model.bones[n].z;
    z[n] = t < 0.5 ? (a.z?.[n] ?? defZ) : (b.z?.[n] ?? defZ);
    if (t < 0.5 ? a.hide?.[n] : b.hide?.[n]) hide[n] = 1;
  }
  return { bones, z, hide, tint: (a.tint || 0) + ((b.tint || 0) - (a.tint || 0)) * e };
}

export function createStage({ cv, cvWrap, getState, callbacks = {} }) {
  const ctx = cv.getContext("2d");

  let CW = Math.max(160, cvWrap?.clientWidth || cv.width || 800);
  let CH_PX = Math.max(160, cvWrap?.clientHeight || cv.height || 600);
  let DPR = Math.min(window.devicePixelRatio || 1, 2);

  let ZOOM = 1;
  let PAN = { x: 0, y: 0 };

  let lastRawW = null;
  let lastW = null;
  let lastPose = null;
  let lastV = ID;
  let hoverBone = null;
  let hoverPivot = false;
  let hoverHandle = -1;
  let drag = null;
  let calib = null; // { bone, gripLocal: [x,y]|null, gripScr: [x,y]|null, cursor: [x,y]|null }
  let ikTarget = null;

  // Reusable offscreen tint canvas (grows lazily, never shrinks/reallocates per bone)
  const tintCv = document.createElement("canvas");
  const tintCtx = tintCv.getContext("2d");

  // 1/4-resolution alpha hit-test masks keyed by imgKey
  const alphaCache = new Map();

  function clearAlphaCache() {
    alphaCache.clear();
  }

  function getAlphaMask(imgKey, img, w, h) {
    const cached = alphaCache.get(imgKey);
    if (cached && cached.img === img) return cached;
    const sw = Math.max(1, Math.ceil(w * ALPHA_SCALE));
    const sh = Math.max(1, Math.ceil(h * ALPHA_SCALE));
    const oc = document.createElement("canvas");
    oc.width = sw;
    oc.height = sh;
    const octx = oc.getContext("2d", { willReadFrequently: true });
    octx.drawImage(img, 0, 0, sw, sh);
    let data = null;
    try {
      data = octx.getImageData(0, 0, sw, sh).data;
    } catch {
      data = null;
    }
    const entry = { img, sw, sh, data };
    alphaCache.set(imgKey, entry);
    return entry;
  }

  function getTinted(img, w, h, colorStyle) {
    if (tintCv.width < w) tintCv.width = w;
    if (tintCv.height < h) tintCv.height = h;
    tintCtx.clearRect(0, 0, w, h);
    tintCtx.globalCompositeOperation = "source-over";
    tintCtx.drawImage(img, 0, 0, w, h);
    tintCtx.globalCompositeOperation = "source-atop";
    tintCtx.fillStyle = colorStyle;
    tintCtx.fillRect(0, 0, w, h);
    tintCtx.globalCompositeOperation = "source-over";
    return tintCv;
  }

  function requestDraw() {
    if (callbacks.onNeedDraw) callbacks.onNeedDraw();
    else draw();
  }

  function VIEW_S(st) {
    const bnd = st?.restBounds || { x0: -100, y0: -200, x1: 100, y1: 100 };
    const yMax = Number.isFinite(st?.floor) ? Math.max(bnd.y1, st.floor) : bnd.y1;
    const figW = Math.max(80, bnd.x1 - bnd.x0);
    const figH = Math.max(80, yMax - bnd.y0);
    return Math.min((CW * 0.72) / figW, (CH_PX * 0.72) / figH);
  }

  function BASE_VIEW(st) {
    const bnd = st?.restBounds || { x0: -100, y0: -200, x1: 100, y1: 100 };
    const yMax = Number.isFinite(st?.floor) ? Math.max(bnd.y1, st.floor) : bnd.y1;
    const s = VIEW_S(st);
    const cx = (bnd.x0 + bnd.x1) / 2;
    const cy = (bnd.y0 + yMax) / 2;
    return [s, 0, 0, s, CW * 0.5 - cx * s, CH_PX * 0.5 - cy * s];
  }

  function VIEW(st, panOverride = PAN, zoomOverride = ZOOM) {
    const B = BASE_VIEW(st);
    const s = B[0] * zoomOverride;
    const tx = (B[4] - CW * 0.5) * zoomOverride + CW * 0.5 + panOverride.x;
    const ty = (B[5] - CH_PX * 0.5) * zoomOverride + CH_PX * 0.5 + panOverride.y;
    return [s, 0, 0, s, tx, ty];
  }

  function zoomAt(factor, sx = CW * 0.5, sy = CH_PX * 0.5) {
    const st = getState();
    const oldV = VIEW(st);
    const wx = (sx - oldV[4]) / oldV[0];
    const wy = (sy - oldV[5]) / oldV[3];
    const nextZoom = clamp(ZOOM * factor, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(nextZoom - ZOOM) < 1e-6) return;
    ZOOM = nextZoom;
    const zeroV = VIEW(st, { x: 0, y: 0 }, ZOOM);
    const [sx0, sy0] = apply(zeroV, wx, wy);
    PAN.x = sx - sx0;
    PAN.y = sy - sy0;
    callbacks.onZoomChange?.(ZOOM);
    requestDraw();
  }

  function zoomFit() {
    ZOOM = 1;
    PAN = { x: 0, y: 0 };
    callbacks.onZoomChange?.(ZOOM);
    requestDraw();
  }

  function focusBone(boneName) {
    const st = getState();
    if (!st?.model) return;
    const name = boneName || st.selBone;
    const b = name && st.model.bones[name];
    if (!b) return;
    const W = lastW || worldMatrices(st.model, {});
    const m = W[name];
    if (!m) return;

    let bx, by, bw = 80, bh = 80;
    const sz = b.img && st.imgSizes?.[b.img];
    if (sz && sz[0] && sz[1]) {
      const [w, h] = sz;
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const [cx, cy] of [[0, 0], [w, 0], [0, h], [w, h]]) {
        const [x, y] = apply(m, cx, cy);
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      bx = (x0 + x1) * 0.5;
      by = (y0 + y1) * 0.5;
      bw = Math.max(40, x1 - x0);
      bh = Math.max(40, y1 - y0);
    } else {
      [bx, by] = apply(m, b.pivot[0], b.pivot[1]);
    }

    const baseS = VIEW_S(st) || 1;
    const desiredS = Math.min((CW * 0.42) / bw, (CH_PX * 0.42) / bh);
    ZOOM = clamp(desiredS / baseS, 0.5, 6);
    const zeroV = VIEW(st, { x: 0, y: 0 }, ZOOM);
    const [sx0, sy0] = apply(zeroV, bx, by);
    PAN.x = CW * 0.5 - sx0;
    PAN.y = CH_PX * 0.5 - sy0;
    callbacks.onZoomChange?.(ZOOM);
    requestDraw();
  }

  function drawPose(c, V, pose, alpha = 1, opts = {}) {
    const st = getState();
    const model = st?.model;
    if (!model || !pose) return { rawW: {}, W: {} };

    const dpr = opts.dpr ?? DPR;
    const sp = opts.spread || 0;
    const only = opts.only || null;
    const vf = opts.viewFilter;

    const rawW = pose.world
      ? { ...(st.restW || {}), ...pose.world }
      : worldMatrices(model, pose.bones);

    const W = {};
    for (const n in model.bones) {
      const m = rawW[n] || ID;
      if (sp > 0.001 && !pose.world) {
        const [ox, oy] = spreadOffsetForBone(model, n, st.restW, st.restBounds, sp);
        W[n] = ox || oy ? [m[0], m[1], m[2], m[3], m[4] + ox, m[5] + oy] : m;
      } else {
        W[n] = m;
      }
    }

    let names;
    if (only) {
      names = model.bones[only] && model.bones[only].img ? [only] : [];
    } else {
      names = imageBones(model);
      names.sort(
        (a, b) =>
          (pose.z?.[a] ?? model.bones[a].z) - (pose.z?.[b] ?? model.bones[b].z)
      );
    }

    const hurtTint = !opts.tintColor && pose.tint && pose.tint > 0.01
      ? `rgba(255, 40, 30, ${(clamp(pose.tint, 0, 1) * 0.58).toFixed(3)})`
      : null;
    const tintStyle = opts.tintColor || hurtTint;

    c.save();
    c.globalAlpha = alpha;
    for (const n of names) {
      if (!only && (pose.hide?.[n] || isViewHidden(vf, n))) continue;
      const b = model.bones[n];
      const img = st.imgs?.[b.img];
      if (!img) continue;
      const sz = st.imgSizes?.[b.img];
      const w = sz?.[0] || img.naturalWidth || img.width;
      const h = sz?.[1] || img.naturalHeight || img.height;
      if (!w || !h) continue;

      const M = mul(mul(V, W[n]), flipM(model, st.imgSizes || {}, n));
      c.setTransform(
        M[0] * dpr,
        M[1] * dpr,
        M[2] * dpr,
        M[3] * dpr,
        M[4] * dpr,
        M[5] * dpr
      );
      const flt = boneFxFilter(b.fx);
      if (flt !== "none") c.filter = flt;
      if (tintStyle) {
        const tcv = getTinted(img, w, h, tintStyle);
        c.drawImage(tcv, 0, 0, w, h, 0, 0, w, h);
      } else {
        c.drawImage(img, 0, 0, w, h);
      }
      if (flt !== "none") c.filter = "none";

      // Hand-wrap / grip overlay: draws a clipped patch of parent hand/forearm OVER the weapon hilt
      if (!only && b.gripOverlay && b.gripOverlay.enabled) {
        const go = b.gripOverlay;
        const srcName = go.sourceBone || b.parent;
        const sb = srcName && model.bones[srcName];
        const sImg = sb && sb.img && st.imgs?.[sb.img];
        if (sb && sImg && W[srcName] && !pose.hide?.[srcName] && !isViewHidden(vf, srcName)) {
          const sSz = st.imgSizes?.[sb.img];
          const sw = sSz?.[0] || sImg.naturalWidth || sImg.width;
          const sh = sSz?.[1] || sImg.naturalHeight || sImg.height;
          if (sw && sh) {
            const cx = (b.pos[0] || 0) + (go.ox || 0);
            const cy = (b.pos[1] || 0) + (go.oy || 0);
            const rx = Math.max(6, go.rx || go.r || 42);
            const ry = Math.max(6, go.ry || go.r || 42);
            const Ms = mul(V, W[srcName]);
            const MsDraw = mul(Ms, flipM(model, st.imgSizes || {}, srcName));
            c.save();
            // Clip in parent post-flip space where b.pos lives
            c.setTransform(Ms[0] * dpr, Ms[1] * dpr, Ms[2] * dpr, Ms[3] * dpr, Ms[4] * dpr, Ms[5] * dpr);
            c.beginPath();
            c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
            c.clip();
            c.setTransform(MsDraw[0] * dpr, MsDraw[1] * dpr, MsDraw[2] * dpr, MsDraw[3] * dpr, MsDraw[4] * dpr, MsDraw[5] * dpr);
            const sFlt = boneFxFilter(sb.fx);
            if (sFlt !== "none") c.filter = sFlt;
            if (tintStyle) {
              const tcv2 = getTinted(sImg, sw, sh, tintStyle);
              c.drawImage(tcv2, 0, 0, sw, sh, 0, 0, sw, sh);
            } else {
              c.drawImage(sImg, 0, 0, sw, sh);
            }
            if (sFlt !== "none") c.filter = "none";
            c.restore();
          }
        }
      }
    }
    c.restore();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.globalAlpha = 1;

    return { rawW, W };
  }

  function strokeBoneBox(V, W, model, imgSizes, name, color, lineWidth = 1.5, dash = null) {
    const b = model.bones[name];
    if (!b || !b.img || !W[name]) return;
    const sz = imgSizes?.[b.img];
    if (!sz || !sz[0] || !sz[1]) return;
    const [w, h] = sz;
    const M = mul(V, W[name]);
    const p0 = apply(M, 0, 0);
    const p1 = apply(M, w, 0);
    const p2 = apply(M, w, h);
    const p3 = apply(M, 0, h);

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineTo(p2[0], p2[1]);
    ctx.lineTo(p3[0], p3[1]);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  function drawPivotDot(x, y, fill, radius = 5, crosshair = false) {
    ctx.save();
    if (crosshair) {
      const arm = radius + 5;
      ctx.strokeStyle = "rgba(17, 14, 20, 0.85)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x - arm, y);
      ctx.lineTo(x + arm, y);
      ctx.moveTo(x, y - arm);
      ctx.lineTo(x, y + arm);
      ctx.stroke();

      ctx.strokeStyle = fill;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(x - arm, y);
      ctx.lineTo(x + arm, y);
      ctx.moveTo(x, y - arm);
      ctx.lineTo(x, y + arm);
      ctx.stroke();
    }
    ctx.fillStyle = fill;
    ctx.strokeStyle = "#110e14";
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function drawScaleRef(V, st) {
    const bnd = st.restBounds || { x0: -100, y0: -200, x1: 100, y1: 100 };
    const floorY = Number.isFinite(st.floor) ? st.floor : bnd.y1;
    const restH = Math.max(40, floorY - bnd.y0);
    const figW = Math.max(40, bnd.x1 - bnd.x0);
    const cx = (bnd.x0 + bnd.x1) * 0.5;

    const rulerX = bnd.x0 - Math.max(34, figW * 0.28);
    const [rx, ry0] = apply(V, rulerX, floorY);
    const [, ry100] = apply(V, rulerX, floorY - restH);
    const [, ry50] = apply(V, rulerX, floorY - restH * 0.5);
    const [, fy] = apply(V, 0, floorY);

    ctx.save();

    // Dashed cyan/teal vertical height ruler on the left
    ctx.strokeStyle = "rgba(77, 226, 240, 0.72)";
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(rx, ry0);
    ctx.lineTo(rx, ry100);
    ctx.stroke();

    // Subtle horizontal height guides at 1.0x and 0.5x across the figure
    const refBoxX = bnd.x1 + Math.max(26, figW * 0.22);
    const box1W = restH * 0.34;
    const [guideEndX] = apply(V, refBoxX + box1W, floorY);
    ctx.strokeStyle = "rgba(77, 226, 240, 0.22)";
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(rx, ry100);
    ctx.lineTo(guideEndX, ry100);
    ctx.moveTo(rx, ry50);
    ctx.lineTo(guideEndX, ry50);
    ctx.stroke();

    // Ruler ticks & labels (1.0x, 0.5x, 0)
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(77, 226, 240, 0.85)";
    ctx.fillStyle = "rgba(120, 236, 246, 0.9)";
    ctx.font = "10px monospace";
    for (const [ty, label] of [
      [ry100, "1.0x"],
      [ry50, "0.5x"],
      [ry0, "0"],
    ]) {
      ctx.beginPath();
      ctx.moveTo(rx - 5, ty);
      ctx.lineTo(rx + 5, ty);
      ctx.stroke();
      const lw = ctx.measureText(label).width;
      ctx.fillText(label, rx - lw - 8, ty + 3.5);
    }

    // Reference human/player silhouette boxes on the floor (1.0x and 0.55x)
    const [bx0, by100] = apply(V, refBoxX, floorY - restH);
    const [bx1] = apply(V, refBoxX + box1W, floorY);
    const box1PxW = Math.max(8, bx1 - bx0);
    const box1PxH = Math.max(8, fy - by100);

    // 1.0x outer reference box
    ctx.fillStyle = "rgba(45, 200, 210, 0.06)";
    ctx.strokeStyle = "rgba(77, 226, 240, 0.5)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(bx0, by100, box1PxW, box1PxH);
    ctx.strokeRect(bx0, by100, box1PxW, box1PxH);

    // 0.55x player silhouette box (nested on the floor inside 1.0x box)
    const box55W = restH * 0.55 * 0.42;
    const box55Left = refBoxX + (box1W - box55W) * 0.5;
    const [px0, py55] = apply(V, box55Left, floorY - restH * 0.55);
    const [px1] = apply(V, box55Left + box55W, floorY);
    const pPxW = Math.max(6, px1 - px0);
    const pPxH = Math.max(6, fy - py55);

    ctx.fillStyle = "rgba(56, 225, 195, 0.13)";
    ctx.strokeStyle = "rgba(72, 238, 205, 0.78)";
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 3]);
    ctx.fillRect(px0, py55, pPxW, pPxH);
    ctx.strokeRect(px0, py55, pPxW, pPxH);

    // Minimal player head+body silhouette inside 0.55x box
    ctx.setLineDash([]);
    const headR = Math.max(2, pPxH * 0.11);
    const pcx = px0 + pPxW * 0.5;
    ctx.fillStyle = "rgba(72, 238, 205, 0.22)";
    ctx.beginPath();
    ctx.arc(pcx, py55 + headR * 1.35, headR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(pcx - pPxW * 0.26, py55 + headR * 2.5, pPxW * 0.52, pPxH * 0.42);

    // Labels for boxes
    ctx.font = "10px monospace";
    ctx.fillStyle = "rgba(120, 236, 246, 0.85)";
    ctx.fillText("1.0x", bx0 + 3, by100 - 4);
    ctx.fillStyle = "rgba(105, 245, 215, 0.9)";
    ctx.fillText("0.55x", px0 + 2, py55 - 4);

    // Subtle horizontal reach ticks on the floor from figure center
    ctx.strokeStyle = "rgba(77, 226, 240, 0.45)";
    ctx.fillStyle = "rgba(110, 220, 235, 0.72)";
    ctx.font = "9px monospace";
    for (const mult of [0.5, 1.0, 1.5]) {
      for (const dir of [-1, 1]) {
        const [tx] = apply(V, cx + dir * restH * mult, floorY);
        ctx.beginPath();
        ctx.moveTo(tx, fy - 3);
        ctx.lineTo(tx, fy + 4);
        ctx.stroke();
        if (dir === 1) {
          const lbl = `${mult.toFixed(1)}x`;
          ctx.fillText(lbl, tx - ctx.measureText(lbl).width * 0.5, fy + 13);
        }
      }
    }

    ctx.restore();
  }

  function drawIKChainOverlay(V, W, model, chain, st, activeTarget) {
    if (!chain) return;
    const bu = model.bones[chain.upper];
    const bm = model.bones[chain.mid];
    if (!bu || !bm || !W[chain.upper] || !W[chain.mid] || !W[chain.tip]) return;

    const pU = apply(mul(V, W[chain.upper]), bu.pivot[0], bu.pivot[1]);
    const pM = apply(mul(V, W[chain.mid]), bm.pivot[0], bm.pivot[1]);
    const pE = apply(mul(V, W[chain.tip]), chain.endLocal[0], chain.endLocal[1]);

    ctx.save();
    if (activeTarget) {
      // Bright magenta/cyan active IK chain line
      ctx.strokeStyle = "rgba(255, 72, 215, 0.92)";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(pU[0], pU[1]);
      ctx.lineTo(pM[0], pM[1]);
      ctx.lineTo(pE[0], pE[1]);
      ctx.stroke();

      // Joint markers
      for (const [jx, jy, col] of [
        [pU[0], pU[1], "#4de2f0"],
        [pM[0], pM[1], "#ff48d7"],
        [pE[0], pE[1], "#4de2f0"],
      ]) {
        ctx.fillStyle = col;
        ctx.strokeStyle = "#110e14";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(jx, jy, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // Target crosshair (account for spread offset of tip if spread active)
      const [sox, soy] =
        st.spread > 0.001
          ? spreadOffsetForBone(model, chain.tip, st.restW, st.restBounds, st.spread)
          : [0, 0];
      const [tx, ty] = apply(V, activeTarget[0] + sox, activeTarget[1] + soy);

      if (Math.hypot(tx - pE[0], ty - pE[1]) > 2) {
        ctx.strokeStyle = "rgba(77, 226, 240, 0.7)";
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(pE[0], pE[1]);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      const arm = 9;
      ctx.strokeStyle = "rgba(17, 14, 20, 0.85)";
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.moveTo(tx - arm, ty);
      ctx.lineTo(tx + arm, ty);
      ctx.moveTo(tx, ty - arm);
      ctx.lineTo(tx, ty + arm);
      ctx.stroke();

      ctx.strokeStyle = "#4de2f0";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(tx - arm, ty);
      ctx.lineTo(tx + arm, ty);
      ctx.moveTo(tx, ty - arm);
      ctx.lineTo(tx, ty + arm);
      ctx.stroke();

      ctx.strokeStyle = "#ff48d7";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(tx, ty, 5.5, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      // Subtle cyan-green passive highlight when IK mode is ON
      ctx.strokeStyle = "rgba(64, 238, 192, 0.72)";
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      ctx.moveTo(pU[0], pU[1]);
      ctx.lineTo(pM[0], pM[1]);
      ctx.lineTo(pE[0], pE[1]);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [jx, jy, r] of [
        [pU[0], pU[1], 3.8],
        [pM[0], pM[1], 3.8],
      ]) {
        ctx.fillStyle = "rgba(64, 238, 192, 0.9)";
        ctx.strokeStyle = "#110e14";
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(jx, jy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // End-effector diamond
      const dr = 4.5;
      ctx.fillStyle = "rgba(77, 226, 240, 0.9)";
      ctx.strokeStyle = "#110e14";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(pE[0], pE[1] - dr);
      ctx.lineTo(pE[0] + dr, pE[1]);
      ctx.lineTo(pE[0], pE[1] + dr);
      ctx.lineTo(pE[0] - dr, pE[1]);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  function writeBoneRot(p, boneName, deg) {
    const v = +deg.toFixed(2);
    if (Math.abs(v) < 0.01) {
      if (p[boneName]) {
        delete p[boneName].r;
        if (Object.keys(p[boneName]).length === 0) delete p[boneName];
      }
    } else {
      if (!p[boneName]) p[boneName] = {};
      p[boneName].r = v;
    }
  }

  function draw() {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#16131a";
    ctx.fillRect(0, 0, CW, CH_PX);

    const st = getState();
    if (!st || !st.model) return;
    const model = st.model;
    const V = VIEW(st);
    lastV = V;

    // Subtle origin crosshair + floor plane
    const [ox, oy] = apply(V, 0, 0);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.04)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ox, 0);
    ctx.lineTo(ox, CH_PX);
    ctx.moveTo(0, oy);
    ctx.lineTo(CW, oy);
    ctx.stroke();

    if (Number.isFinite(st.floor)) {
      const [, fy] = apply(V, 0, st.floor);
      if (fy < CH_PX) {
        ctx.fillStyle = "rgba(8, 6, 12, 0.42)";
        ctx.fillRect(0, fy, CW, Math.max(0, CH_PX - fy));
      }
      ctx.strokeStyle = "#483d59";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, fy + 0.5);
      ctx.lineTo(CW, fy + 0.5);
      ctx.stroke();
    }

    if (st.scaleRef) {
      drawScaleRef(V, st);
    }

    const A = model.anims[st.curAnim];
    const previewFps = Number(st.previewFps) || 0;
    const sampleT =
      !st.edit && A && previewFps > 0 && !st.paused
        ? quantizeTime(st.t, previewFps, A.dur, A.loop)
        : st.t;

    // Onion skin (previous & next keyframes)
    if (st.onion && !st.edit && A && !A.physics && A.keys && A.keys.length > 1) {
      const K = A.keys;
      const rawU = A.dur > 0 ? st.t / A.dur : 0;
      const u = A.loop ? ((rawU % 1) + 1) % 1 : clamp(rawU, 0, 1);
      let prevIdx = -1;
      let nextIdx = -1;
      const skIdx = Number.isInteger(st.selKey) ? st.selKey : K.indexOf(st.selKey);
      if (
        st.paused &&
        skIdx >= 0 &&
        skIdx < K.length &&
        Math.abs(u - K[skIdx].u) < 0.01
      ) {
        prevIdx = skIdx > 0 ? skIdx - 1 : A.loop ? K.length - 2 : -1;
        nextIdx = skIdx < K.length - 1 ? skIdx + 1 : A.loop ? 1 : -1;
      } else {
        let i = 0;
        while (i < K.length - 2 && u > K[i + 1].u) i++;
        prevIdx = i;
        nextIdx = Math.min(i + 1, K.length - 1);
      }
      if (prevIdx >= 0 && K[prevIdx]) {
        drawPose(ctx, V, keyPose(model, K[prevIdx]), 0.24, {
          spread: st.spread,
          viewFilter: st.hiddenView,
          dpr: DPR,
          tintColor: "rgba(75, 170, 255, 0.35)",
        });
      }
      if (nextIdx >= 0 && nextIdx !== prevIdx && K[nextIdx]) {
        drawPose(ctx, V, keyPose(model, K[nextIdx]), 0.22, {
          spread: st.spread,
          viewFilter: st.hiddenView,
          dpr: DPR,
          tintColor: "rgba(85, 230, 145, 0.35)",
        });
      }
    }

    // Main pose
    let pose;
    if (st.edit) {
      pose = keyPose(model, { p: {} });
    } else {
      pose = getPose(model, st.curAnim, sampleT, st.restW, st.floor, st.imgSizes);
      if (st.blendFrom && st.blendT >= 0 && st.blendT < 1) {
        pose = blendPoses(model, st.blendFrom, pose, st.blendT);
      }
    }

    const { rawW, W } = drawPose(ctx, V, pose, 1, {
      spread: st.spread,
      viewFilter: st.hiddenView,
      dpr: DPR,
    });
    lastRawW = rawW;
    lastW = W;
    lastPose = pose;

    // Dashed tether lines for detached (sep) or spread bones
    for (const n in model.bones) {
      const b = model.bones[n];
      if (!b.parent || !model.bones[b.parent] || !W[n] || !W[b.parent]) continue;
      if (pose.hide?.[n] || isViewHidden(st.hiddenView, n)) continue;

      const detached = !pose.world && isSep(model, pose.bones, n);
      const isSpread = st.spread > 0.001 && !pose.world;
      if (!detached && !isSpread) continue;

      const [bx, by] = apply(mul(V, W[n]), b.pivot[0], b.pivot[1]);
      const [px, py] = apply(mul(V, W[b.parent]), b.pos[0], b.pos[1]);
      if (Math.hypot(bx - px, by - py) < 2) continue;

      ctx.save();
      ctx.strokeStyle = detached
        ? "rgba(255, 152, 64, 0.85)"
        : "rgba(145, 195, 230, 0.45)";
      ctx.lineWidth = detached ? 1.5 : 1;
      ctx.setLineDash(detached ? [5, 4] : [3, 4]);
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(bx, by);
      ctx.stroke();

      if (detached) {
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(px, py, 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Detached bone subtle outlines
    if (!pose.world) {
      for (const n in model.bones) {
        if (n === st.selBone) continue;
        if (pose.hide?.[n] || isViewHidden(st.hiddenView, n)) continue;
        if (isSep(model, pose.bones, n)) {
          strokeBoneBox(V, W, model, st.imgSizes, n, "rgba(255, 148, 54, 0.55)", 1.25, [4, 3]);
        }
      }
    }

    // Hover outline
    if (hoverBone && hoverBone !== st.selBone && W[hoverBone]) {
      strokeBoneBox(
        V,
        W,
        model,
        st.imgSizes,
        hoverBone,
        "rgba(165, 220, 255, 0.6)",
        1.25,
        [4, 3]
      );
    }

    // Selected bone outline (orange for detached, yellow for selected) + 4 draggable scale corner handles
    const selBone = st.selBone;
    const selDetached = selBone && !pose.world && isSep(model, pose.bones, selBone);
    if (selBone && W[selBone] && !pose.hide?.[selBone] && !isViewHidden(st.hiddenView, selBone)) {
      const boxCol = selDetached ? "#ff9436" : "#ffd84d";
      strokeBoneBox(V, W, model, st.imgSizes, selBone, boxCol, 2);
      const corners = getBoneCorners(V, W, model, st.imgSizes, selBone);
      if (corners && !pose.world) {
        ctx.save();
        for (let ci = 0; ci < corners.length; ci++) {
          const [cx, cy] = corners[ci];
          const hot = ci === hoverHandle || st.tool === "scale";
          const r = hot ? 5 : 4;
          ctx.fillStyle = hot ? "#5ce1e6" : "#1a1622";
          ctx.strokeStyle = hot ? "#ffffff" : boxCol;
          ctx.lineWidth = 1.5;
          ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
          ctx.strokeRect(cx - r, cy - r, r * 2, r * 2);
        }
        ctx.restore();
      }
    }

    // Optional pivot & skeleton overlay
    if (st.showPivots || st.edit) {
      ctx.save();
      ctx.strokeStyle = "rgba(185, 165, 225, 0.5)";
      ctx.lineWidth = 1.25;
      for (const n in model.bones) {
        const b = model.bones[n];
        if (!b.parent || !model.bones[b.parent] || !W[n] || !W[b.parent]) continue;
        if (pose.hide?.[n] || isViewHidden(st.hiddenView, n)) continue;
        if (!pose.world && isSep(model, pose.bones, n)) continue;
        const pb = model.bones[b.parent];
        const [x0, y0] = apply(mul(V, W[b.parent]), pb.pivot[0], pb.pivot[1]);
        const [x1, y1] = apply(mul(V, W[n]), b.pivot[0], b.pivot[1]);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }
      ctx.restore();

      for (const n in model.bones) {
        if (n === selBone) continue;
        if (pose.hide?.[n] || isViewHidden(st.hiddenView, n) || !W[n]) continue;
        const b = model.bones[n];
        const [px, py] = apply(mul(V, W[n]), b.pivot[0], b.pivot[1]);
        const det = !pose.world && isSep(model, pose.bones, n);
        const isHov = n === hoverBone;
        const fill = st.edit
          ? isHov ? "#8bf3f7" : "#5ce1e6"
          : det ? "#ff9436" : isHov ? "#ffffff" : "#cfc0e6";
        drawPivotDot(px, py, fill, isHov ? 5.5 : 4.2, false);
      }
    }

    // 2-Bone IK chain overlay (active drag target or subtle cyan-green chain highlight)
    if (!st.edit && !pose.world) {
      if (drag?.started && drag.ikChain) {
        drawIKChainOverlay(V, W, model, drag.ikChain, st, ikTarget);
      } else if (st.ik && selBone && W[selBone] && !pose.hide?.[selBone] && !isViewHidden(st.hiddenView, selBone)) {
        const activeChain = getChainForBone(model, selBone, rawW, st.imgSizes, pose.bones);
        if (activeChain) {
          drawIKChainOverlay(V, W, model, activeChain, st, null);
        }
      }
    }

    // Selected bone pivot dot (always shown)
    if (selBone && model.bones[selBone] && W[selBone]) {
      const sb = model.bones[selBone];
      const [px, py] = apply(mul(V, W[selBone]), sb.pivot[0], sb.pivot[1]);
      const pColor = st.edit ? "#5ce1e6" : selDetached ? "#ff9436" : "#ffd84d";
      drawPivotDot(px, py, pColor, st.edit ? 6 : 5, true);
    }

    // Hover/selected label when pivots or edit mode active
    const labelBone = hoverBone || (st.edit ? selBone : null);
    if ((st.showPivots || st.edit) && labelBone && model.bones[labelBone] && W[labelBone]) {
      const lb = model.bones[labelBone];
      const [lx, ly] = apply(mul(V, W[labelBone]), lb.pivot[0], lb.pivot[1]);
      ctx.save();
      ctx.font = "11px system-ui, sans-serif";
      const tw = ctx.measureText(labelBone).width;
      ctx.fillStyle = "rgba(17, 14, 20, 0.78)";
      ctx.fillRect(lx + 9, ly - 15, tw + 8, 16);
      ctx.fillStyle = labelBone === selBone ? "#ffd84d" : "#dce8f5";
      ctx.fillText(labelBone, lx + 13, ly - 3);
      ctx.restore();
    }

    // 2-click Weapon Calibrate overlay
    if (calib) {
      ctx.save();
      const msg = calib.gripLocal
        ? `CALIBRATE ${calib.bone}: click 2/2 — TIP (blade end) · Esc cancel`
        : `CALIBRATE ${calib.bone}: click 1/2 — GRIP (handle) · Esc cancel`;
      ctx.font = "bold 12px system-ui, sans-serif";
      const mw = ctx.measureText(msg).width;
      const bx = Math.max(10, (CW - mw - 24) * 0.5);
      ctx.fillStyle = "rgba(25, 62, 82, 0.92)";
      ctx.strokeStyle = "#5ce1e6";
      ctx.lineWidth = 1.5;
      ctx.fillRect(bx, 30, mw + 24, 24);
      ctx.strokeRect(bx, 30, mw + 24, 24);
      ctx.fillStyle = "#e8fbff";
      ctx.fillText(msg, bx + 12, 46);

      if (calib.gripLocal && W[calib.bone]) {
        const [gx, gy] = apply(mul(V, W[calib.bone]), calib.gripLocal[0], calib.gripLocal[1]);
        drawPivotDot(gx, gy, "#5ce1e6", 6, true);
        if (calib.cursor) {
          ctx.strokeStyle = "#ffd84d";
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(gx, gy);
          ctx.lineTo(calib.cursor[0], calib.cursor[1]);
          ctx.stroke();
          ctx.setLineDash([]);
          drawPivotDot(calib.cursor[0], calib.cursor[1], "#ffd84d", 4.5, false);
        }
      }
      ctx.restore();
    }

    // Compact HUD line at top-left
    const parts = [
      model.meta?.name || "model",
      st.curAnim || "-",
      A ? `${st.t.toFixed(2)}s/${A.dur.toFixed(2)}s` : `${st.t.toFixed(2)}s`,
      `${Math.round(ZOOM * 100)}%`,
      st.edit ? "EDIT RIG" : `tool:${st.tool || "rotate"}`,
    ];
    if (previewFps > 0) parts.push(`${previewFps}fps`);
    if (st.ik && !st.edit) parts.push(st.ikFlip ? "IK(flip)" : "IK");
    if (st.isolate) parts.push("ISOLATE");
    if (st.spread > 0.001) parts.push(`spread:${Math.round(st.spread * 100)}%`);
    if (selBone) parts.push(selDetached ? `sel:${selBone} [sep]` : `sel:${selBone}`);
    const hud = parts.join("  ·  ");

    ctx.save();
    ctx.font = "11px monospace";
    const hudW = ctx.measureText(hud).width;
    ctx.fillStyle = "rgba(17, 14, 20, 0.72)";
    ctx.fillRect(6, 6, Math.min(CW - 12, hudW + 14), 20);
    ctx.fillStyle = st.edit ? "#8bf3f7" : "#cfc7da";
    ctx.fillText(hud, 13, 20);
    ctx.restore();
  }

  function pick(mx, my) {
    const st = getState();
    if (!st?.model || !lastW || !lastV) return null;
    const model = st.model;
    const pose = lastPose;

    // 1. Pivot dots first (10px radius)
    let pivCandidates;
    if (st.edit || st.showPivots) {
      pivCandidates = Object.keys(model.bones).filter(
        n => lastW[n] && !pose?.hide?.[n] && !isViewHidden(st.hiddenView, n)
      );
      pivCandidates.sort((a, b) => {
        if (a === st.selBone) return -1;
        if (b === st.selBone) return 1;
        return (pose?.z?.[b] ?? model.bones[b].z) - (pose?.z?.[a] ?? model.bones[a].z);
      });
    } else if (
      st.selBone &&
      model.bones[st.selBone] &&
      lastW[st.selBone] &&
      !pose?.hide?.[st.selBone] &&
      !isViewHidden(st.hiddenView, st.selBone)
    ) {
      pivCandidates = [st.selBone];
    } else {
      pivCandidates = [];
    }

    for (const n of pivCandidates) {
      const b = model.bones[n];
      const [px, py] = apply(mul(lastV, lastW[n]), b.pivot[0], b.pivot[1]);
      if (Math.hypot(mx - px, my - py) <= PIVOT_HIT_R) {
        return { bone: n, hitPivot: true };
      }
    }

    // 2. Image bones sorted by z descending with bbox early reject + 1/4-res alpha mask
    const names = imageBones(model).filter(
      n => lastW[n] && !pose?.hide?.[n] && !isViewHidden(st.hiddenView, n)
    );
    names.sort(
      (a, b) => (pose?.z?.[b] ?? model.bones[b].z) - (pose?.z?.[a] ?? model.bones[a].z)
    );

    for (const n of names) {
      const b = model.bones[n];
      const img = st.imgs?.[b.img];
      if (!img) continue;
      const sz = st.imgSizes?.[b.img];
      const w = sz?.[0] || img.naturalWidth || img.width;
      const h = sz?.[1] || img.naturalHeight || img.height;
      if (!w || !h) continue;

      const M = mul(mul(lastV, lastW[n]), flipM(model, st.imgSizes || {}, n));
      const [lx, ly] = invLin(M, mx - M[4], my - M[5]);
      if (lx < 0 || ly < 0 || lx >= w || ly >= h) continue;

      const mask = getAlphaMask(b.img, img, w, h);
      if (!mask.data) return { bone: n, hitPivot: false };
      const ax = Math.min(mask.sw - 1, Math.max(0, Math.floor(lx * ALPHA_SCALE)));
      const ay = Math.min(mask.sh - 1, Math.max(0, Math.floor(ly * ALPHA_SCALE)));
      if (mask.data[(ay * mask.sw + ax) * 4 + 3] > 16) {
        return { bone: n, hitPivot: false };
      }
    }
    return null;
  }

  function getBoneCorners(V, W, model, imgSizes, boneName) {
    const b = boneName && model?.bones?.[boneName];
    if (!b || !b.img || !W?.[boneName]) return null;
    const sz = imgSizes?.[b.img];
    const w = sz?.[0];
    const h = sz?.[1];
    if (!w || !h) return null;
    const M = mul(mul(V, W[boneName]), flipM(model, imgSizes || {}, boneName));
    return [
      apply(M, 0, 0),
      apply(M, w, 0),
      apply(M, w, h),
      apply(M, 0, h),
    ];
  }

  function hitScaleHandle(mx, my, st) {
    if (!st?.model || !st.selBone || !lastW || lastPose?.world) return -1;
    if (lastPose?.hide?.[st.selBone] || isViewHidden(st.hiddenView, st.selBone)) return -1;
    const corners = getBoneCorners(lastV, lastW, st.model, st.imgSizes, st.selBone);
    if (!corners) return -1;
    for (let i = 0; i < corners.length; i++) {
      if (Math.hypot(mx - corners[i][0], my - corners[i][1]) <= 9) return i;
    }
    return -1;
  }

  function canvasXY(e) {
    const r = cv.getBoundingClientRect();
    const sx = r.width > 0 ? CW / r.width : 1;
    const sy = r.height > 0 ? CH_PX / r.height : 1;
    return [(e.clientX - r.left) * sx, (e.clientY - r.top) * sy];
  }

  function updateCursor(st) {
    if (calib) {
      cv.style.cursor = "crosshair";
      return;
    }
    if (drag) {
      cv.style.cursor =
        drag.kind === "pan"
          ? "grabbing"
          : drag.ikChain
            ? "crosshair"
            : drag.kind === "poseScale" || drag.kind === "editScale"
              ? "nwse-resize"
              : "move";
      return;
    }
    if (st?.tool === "pan") {
      cv.style.cursor = "grab";
    } else if (hoverHandle >= 0 || (hoverBone && st?.tool === "scale")) {
      cv.style.cursor = "nwse-resize";
    } else if (hoverPivot && st?.edit) {
      cv.style.cursor = "crosshair";
    } else if (hoverBone) {
      cv.style.cursor = st?.tool === "move" || st?.edit ? "move" : "grab";
    } else {
      cv.style.cursor = "default";
    }
  }

  function onPointerDown(e) {
    const st = getState();
    if (!st?.model) return;
    const isLeft = e.button === 0;
    const isMiddle = e.button === 1;
    const isRight = e.button === 2;
    if (!isLeft && !isMiddle && !isRight) return;

    e.preventDefault();
    const [mx, my] = canvasXY(e);

    // Pan: middle-drag, Alt+drag, or pan tool
    if (isMiddle || e.altKey || st.tool === "pan") {
      try { cv.setPointerCapture(e.pointerId); } catch {}
      drag = {
        kind: "pan",
        pointerId: e.pointerId,
        sx: mx,
        sy: my,
        pan0: { x: PAN.x, y: PAN.y },
        started: true,
      };
      updateCursor(st);
      return;
    }

    // 2-click Weapon Calibrate mode (Click 1 = Grip, Click 2 = Tip)
    if (calib && isLeft) {
      const bName = calib.bone;
      const Wb = lastW?.[bName];
      if (!Wb) {
        calib = null;
        updateCursor(st);
        requestDraw();
        return;
      }
      const M = mul(lastV, Wb);
      const localPt = invLin(M, mx - M[4], my - M[5]);
      if (!calib.gripLocal) {
        calib.gripLocal = localPt;
        calib.cursor = [mx, my];
        callbacks.onStatus?.(`grip set on ${bName} — now click the weapon TIP`);
        requestDraw();
      } else {
        const grip = calib.gripLocal;
        calib = null;
        updateCursor(st);
        callbacks.onCalibrateDone?.(bName, grip, localPt);
        requestDraw();
      }
      return;
    }

    // Corner scale handle on currently selected bone (works in any tool!)
    const handleIdx = isLeft ? hitScaleHandle(mx, my, st) : -1;
    if (handleIdx >= 0 && st.selBone && st.model.bones[st.selBone]) {
      try { cv.setPointerCapture(e.pointerId); } catch {}
      const boneName = st.selBone;
      const b = st.model.bones[boneName];
      const Wb = lastW?.[boneName] || ID;
      const [pivSx, pivSy] = apply(mul(lastV, Wb), b.pivot[0], b.pivot[1]);
      const dist0 = Math.max(8, Math.hypot(mx - pivSx, my - pivSy));
      drag = {
        kind: st.edit ? "editScale" : "poseScale",
        pointerId: e.pointerId,
        bone: boneName,
        sx: mx,
        sy: my,
        V: [...lastV],
        pivSx,
        pivSy,
        dist0,
        restS0: b.rest.s || 1,
        started: false,
      };
      updateCursor(st);
      return;
    }

    const hit = pick(mx, my);
    if (!hit) {
      // Right-drag on empty space -> pan
      if (isRight) {
        try { cv.setPointerCapture(e.pointerId); } catch {}
        drag = {
          kind: "pan",
          pointerId: e.pointerId,
          sx: mx,
          sy: my,
          pan0: { x: PAN.x, y: PAN.y },
          started: true,
        };
        updateCursor(st);
      }
      return;
    }

    try { cv.setPointerCapture(e.pointerId); } catch {}
    const boneName = hit.bone;
    callbacks.onSelectBone?.(boneName);

    if (st.edit) {
      const b = st.model.bones[boneName];
      const rawW = lastRawW || worldMatrices(st.model, {});
      const P0 = !b.sep && b.parent && rawW[b.parent] ? rawW[b.parent] : ID;
      const Wb0 = rawW[boneName] || ID;
      if (isLeft && st.tool === "scale") {
        const [pivSx, pivSy] = apply(mul(lastV, lastW?.[boneName] || Wb0), b.pivot[0], b.pivot[1]);
        drag = {
          kind: "editScale",
          pointerId: e.pointerId,
          bone: boneName,
          sx: mx,
          sy: my,
          V: [...lastV],
          pivSx,
          pivSy,
          dist0: Math.max(8, Math.hypot(mx - pivSx, my - pivSy)),
          restS0: b.rest.s || 1,
          started: false,
        };
      } else {
        const isMovePart = isRight || e.shiftKey || st.tool === "move" || !hit.hitPivot;
        drag = {
          kind: isMovePart ? "editPos" : "editPivot",
          pointerId: e.pointerId,
          bone: boneName,
          sx: mx,
          sy: my,
          V: [...lastV],
          P0,
          Wb0,
          pos0: [b.pos[0], b.pos[1]],
          piv0: [b.pivot[0], b.pivot[1]],
          started: false,
        };
      }
    } else {
      const isMove = isRight || e.shiftKey || st.tool === "move";
      const isScale = !isMove && st.tool === "scale";
      const b = st.model.bones[boneName];
      const [pivSx, pivSy] = apply(mul(lastV, lastW?.[boneName] || ID), b.pivot[0], b.pivot[1]);
      drag = {
        kind: isMove ? "poseMove" : isScale ? "poseScale" : "poseRotate",
        isMove,
        pointerId: e.pointerId,
        bone: boneName,
        sx: mx,
        sy: my,
        V: [...lastV],
        pivSx,
        pivSy,
        dist0: Math.max(8, Math.hypot(mx - pivSx, my - pivSy)),
        started: false,
      };
    }
    updateCursor(st);
  }

  function initPoseDrag(d) {
    const k = callbacks.onStartPoseDrag?.(d.bone);
    if (!k) return false;
    const st = getState();
    const model = st.model;
    const b = model.bones[d.bone];
    const startPose = keyPose(model, k);
    const startRawW = worldMatrices(model, startPose.bones);
    const detached = isSep(model, k.p, d.bone);

    d.started = true;
    d.key = k;
    d.detached = detached;
    d.P0 = !detached && b.parent && startRawW[b.parent] ? startRawW[b.parent] : ID;
    d.x0 = chan(k.p, d.bone, "x");
    d.y0 = chan(k.p, d.bone, "y");
    d.r0 = chan(k.p, d.bone, "r");
    d.s0 = chan(k.p, d.bone, "s");
    d.refR = neighbourR(model, st.curAnim, k, d.bone);

    const [sox, soy] = spreadOffsetForBone(model, d.bone, st.restW, st.restBounds, st.spread);
    const m0 = startRawW[d.bone] || ID;
    const dispM = sox || soy ? [m0[0], m0[1], m0[2], m0[3], m0[4] + sox, m0[5] + soy] : m0;
    const [pivSx, pivSy] = apply(mul(d.V, dispM), b.pivot[0], b.pivot[1]);
    d.pivSx = pivSx;
    d.pivSy = pivSy;
    d.dist0 = Math.max(8, Math.hypot(d.sx - pivSx, d.sy - pivSy));
    d.lastAng = (Math.atan2(d.sy - pivSy, d.sx - pivSx) * 180) / Math.PI;
    d.cumDelta = 0;

    // 2-Bone IK chain setup when IK is active on left-drag (non-move, non-scale)
    d.ikChain = null;
    if (st.ik && !d.isMove && d.kind === "poseRotate") {
      const chain = getChainForBone(model, d.bone, startRawW, st.imgSizes, startPose.bones);
      if (
        chain &&
        startRawW[chain.upper] &&
        startRawW[chain.mid] &&
        startRawW[chain.tip] &&
        model.bones[chain.upper] &&
        model.bones[chain.mid]
      ) {
        d.ikChain = chain;
        d.upperR0 = chan(k.p, chain.upper, "r");
        d.midR0 = chan(k.p, chain.mid, "r");
        d.W0 = startRawW;
        d.endWorld0 = apply(startRawW[chain.tip], chain.endLocal[0], chain.endLocal[1]);
        d.upperWorld0 = apply(
          startRawW[chain.upper],
          model.bones[chain.upper].pivot[0],
          model.bones[chain.upper].pivot[1]
        );
        d.midWorld0 = apply(
          startRawW[chain.mid],
          model.bones[chain.mid].pivot[0],
          model.bones[chain.mid].pivot[1]
        );
        ikTarget = [d.endWorld0[0], d.endWorld0[1]];
      }
    }

    if (st.isolate && !d.ikChain) {
      d.isoChildren = childrenOf(model, d.bone)
        .filter(cn => !isSep(model, k.p, cn))
        .map(cn => ({
          name: cn,
          W0: startRawW[cn],
          refR: neighbourR(model, st.curAnim, k, cn),
        }));
    } else {
      d.isoChildren = null;
    }
    return true;
  }

  function applyIsolateCompensation(st, d) {
    if (!d.isoChildren || !d.isoChildren.length) return;
    const model = st.model;
    const k = d.key;
    const curPose = keyPose(model, k);
    const curW = worldMatrices(model, curPose.bones);
    const W_parent = curW[d.bone];
    if (!W_parent) return;

    for (const ch of d.isoChildren) {
      const cb = model.bones[ch.name];
      if (!cb || !ch.W0) continue;
      const vals = localChannelsFromWorld(W_parent, ch.W0, cb, ch.refR);
      if (!k.p[ch.name]) k.p[ch.name] = {};
      k.p[ch.name].x = vals.x;
      k.p[ch.name].y = vals.y;
      k.p[ch.name].r = vals.r;
      if (Math.abs(vals.s - 1) > 0.001 || k.p[ch.name].s !== undefined) {
        k.p[ch.name].s = vals.s;
      }
    }
  }

  function onPointerMove(e) {
    const st = getState();
    const [mx, my] = canvasXY(e);

    if (!drag) {
      if (calib) {
        calib.cursor = [mx, my];
        updateCursor(st);
        requestDraw();
        return;
      }
      const nextHandle = hitScaleHandle(mx, my, st);
      const hit = nextHandle >= 0 ? null : pick(mx, my);
      const nextBone = nextHandle >= 0 ? st.selBone : hit ? hit.bone : null;
      const nextPivot = hit ? hit.hitPivot : false;
      if (nextBone !== hoverBone || nextPivot !== hoverPivot || nextHandle !== hoverHandle) {
        hoverBone = nextBone;
        hoverPivot = nextPivot;
        hoverHandle = nextHandle;
        updateCursor(st);
        requestDraw();
      }
      return;
    }

    if (e.pointerId !== drag.pointerId) return;

    if (drag.kind === "pan") {
      PAN.x = drag.pan0.x + (mx - drag.sx);
      PAN.y = drag.pan0.y + (my - drag.sy);
      requestDraw();
      return;
    }

    if (!drag.started && Math.hypot(mx - drag.sx, my - drag.sy) < DRAG_THRESHOLD) {
      return;
    }

    if (drag.kind === "editPos" || drag.kind === "editPivot") {
      if (!drag.started) {
        drag.started = true;
        callbacks.onStartEditDrag?.(drag.bone);
      }
      const b = st.model.bones[drag.bone];
      const wdx = (mx - drag.sx) / drag.V[0];
      const wdy = (my - drag.sy) / drag.V[3];
      const [ldx, ldy] = invLin(drag.P0, wdx, wdy);
      b.pos[0] = +(drag.pos0[0] + ldx).toFixed(2);
      b.pos[1] = +(drag.pos0[1] + ldy).toFixed(2);
      if (drag.kind === "editPivot") {
        const [pdx, pdy] = invLin(drag.Wb0, wdx, wdy);
        b.pivot[0] = +(drag.piv0[0] + pdx).toFixed(2);
        b.pivot[1] = +(drag.piv0[1] + pdy).toFixed(2);
        callbacks.onStatus?.(`pivot ${drag.bone}: ${b.pivot[0]}, ${b.pivot[1]}`);
      } else {
        callbacks.onStatus?.(`pos ${drag.bone}: ${b.pos[0]}, ${b.pos[1]}`);
      }
      callbacks.onEditRigChange?.();
      requestDraw();
      return;
    }

    if (drag.kind === "editScale") {
      if (!drag.started) {
        drag.started = true;
        callbacks.onStartEditDrag?.(drag.bone);
      }
      const b = st.model.bones[drag.bone];
      const distNow = Math.max(4, Math.hypot(mx - drag.pivSx, my - drag.pivSy));
      let nextS = clamp(drag.restS0 * (distNow / drag.dist0), 0.1, 8);
      if (e.ctrlKey) nextS = Math.round(nextS * 20) / 20;
      b.rest.s = +nextS.toFixed(3);
      callbacks.onStatus?.(`rest scale ${drag.bone}: ${b.rest.s}×`);
      callbacks.onEditRigChange?.();
      requestDraw();
      return;
    }

    if (drag.kind === "poseMove" || drag.kind === "poseRotate" || drag.kind === "poseScale") {
      if (!drag.started) {
        if (!initPoseDrag(drag)) {
          try { cv.releasePointerCapture(drag.pointerId); } catch {}
          drag = null;
          updateCursor(st);
          return;
        }
        updateCursor(getState());
      }
      const curSt = getState();
      const k = drag.key;

      if (drag.ikChain) {
        const chain = drag.ikChain;
        const targetPos = [
          drag.endWorld0[0] + (mx - drag.sx) / drag.V[0],
          drag.endWorld0[1] + (my - drag.sy) / drag.V[3],
        ];
        ikTarget = targetPos;
        const { dUpperDeg = 0, dMidDeg = 0 } =
          solveTwoBoneIK(drag.upperWorld0, drag.midWorld0, drag.endWorld0, targetPos, {
            flipBend: !!curSt.ikFlip,
          }) || {};
        const upperR = nearEquiv(
          drag.upperR0 + dUpperDeg,
          neighbourR(curSt.model, curSt.curAnim, k, chain.upper)
        );
        const midR = nearEquiv(
          drag.midR0 + dMidDeg,
          neighbourR(curSt.model, curSt.curAnim, k, chain.mid)
        );
        writeBoneRot(k.p, chain.upper, upperR);
        writeBoneRot(k.p, chain.mid, midR);
        callbacks.onStatus?.(
          `IK ${chain.upper}: ${upperR.toFixed(1)}°, ${chain.mid}: ${midR.toFixed(1)}°`
        );
        callbacks.onPoseChange?.(k);
        requestDraw();
        return;
      }

      if (!k.p[drag.bone]) k.p[drag.bone] = {};

      if (drag.kind === "poseMove") {
        const wdx = (mx - drag.sx) / drag.V[0];
        const wdy = (my - drag.sy) / drag.V[3];
        const [ldx, ldy] = invLin(drag.P0, wdx, wdy);
        k.p[drag.bone].x = +(drag.x0 + ldx).toFixed(2);
        k.p[drag.bone].y = +(drag.y0 + ldy).toFixed(2);
        callbacks.onStatus?.(
          `${drag.bone}: x ${k.p[drag.bone].x}, y ${k.p[drag.bone].y}`
        );
      } else if (drag.kind === "poseScale") {
        const distNow = Math.max(4, Math.hypot(mx - drag.pivSx, my - drag.pivSy));
        let nextS = clamp(drag.s0 * (distNow / drag.dist0), 0.1, 6);
        if (e.ctrlKey) nextS = Math.round(nextS * 20) / 20;
        if (Math.abs(nextS - 1) < 1e-4) {
          delete k.p[drag.bone].s;
          if (!Object.keys(k.p[drag.bone]).length) delete k.p[drag.bone];
        } else {
          k.p[drag.bone].s = +nextS.toFixed(3);
        }
        callbacks.onStatus?.(`${drag.bone}: scale ${nextS.toFixed(2)}×`);
      } else {
        const curAng = (Math.atan2(my - drag.pivSy, mx - drag.pivSx) * 180) / Math.PI;
        const step = nearEquiv(curAng - drag.lastAng, 0);
        drag.cumDelta += step;
        drag.lastAng = curAng;
        let r = drag.r0 + drag.cumDelta;
        r = nearEquiv(r, drag.refR);
        if (e.ctrlKey) r = Math.round(r / 5) * 5;
        k.p[drag.bone].r = +r.toFixed(2);
        callbacks.onStatus?.(`${drag.bone}: r ${k.p[drag.bone].r}°`);
      }

      applyIsolateCompensation(curSt, drag);
      callbacks.onPoseChange?.(k);
      requestDraw();
    }
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    try { cv.releasePointerCapture(e.pointerId); } catch {}
    const finished = drag;
    drag = null;
    const hadIk = !!ikTarget || !!finished.ikChain;
    ikTarget = null;
    updateCursor(getState());
    if (hadIk) requestDraw();

    if (finished.kind === "poseMove" || finished.kind === "poseRotate" || finished.kind === "poseScale") {
      callbacks.onDragEnd?.(true, finished.started);
    } else if (finished.kind === "editPos" || finished.kind === "editPivot" || finished.kind === "editScale") {
      callbacks.onDragEnd?.(false, finished.started);
    }
  }

  function onPointerLeave() {
    if (!drag && (hoverBone || hoverPivot || hoverHandle >= 0)) {
      hoverBone = null;
      hoverPivot = false;
      hoverHandle = -1;
      requestDraw();
    }
  }

  function onWheel(e) {
    e.preventDefault();
    const [mx, my] = canvasXY(e);
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoomAt(factor, mx, my);
  }

  function onContextMenu(e) {
    e.preventDefault();
  }

  function resize() {
    const r = cvWrap.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const nextW = Math.max(120, Math.round(r.width));
    const nextH = Math.max(80, Math.round(r.height));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.round(nextW * nextDpr);
    const bh = Math.round(nextH * nextDpr);
    if (nextW === CW && nextH === CH_PX && nextDpr === DPR && cv.width === bw && cv.height === bh) return;
    CW = nextW;
    CH_PX = nextH;
    DPR = nextDpr;
    cv.width = bw;
    cv.height = bh;
    requestDraw();
  }

  function drawFrameToCanvas(targetCtx, animName, time, size, useRestPose = false, onlyBone = null) {
    const st = getState();
    const model = st?.model;
    if (!model || !targetCtx) return false;
    const exp = model.meta?.export || {};
    const expSize = exp.size || 1024;
    const outSize = size || expSize;
    const ratio = outSize / expSize;
    const baseGroundY = exp.groundY ?? Math.round(expSize * 0.95);
    const baseFigureH = exp.figureH || Math.round(expSize * 0.55);
    const groundY = baseGroundY * ratio;
    const figureH = baseFigureH * ratio;

    const bnd = st.restBounds || { x0: -100, y0: -200, x1: 100, y1: 100 };
    const floorY = Number.isFinite(st.floor) ? st.floor : bnd.y1;
    const restH = Math.max(1, floorY - bnd.y0);
    const s = figureH / restH;
    const cx = (bnd.x0 + bnd.x1) * 0.5;
    const V_exp = [s, 0, 0, s, outSize * 0.5 - cx * s, groundY - floorY * s];

    const pose = useRestPose
      ? keyPose(model, { p: {} })
      : getPose(model, animName, time, st.restW, st.floor, st.imgSizes);
    drawPose(targetCtx, V_exp, pose, 1, {
      spread: 0,
      viewFilter: null,
      only: onlyBone,
      dpr: 1,
    });
    return true;
  }

  function renderExport(animName, time, onlyBone = null, useRestPose = false) {
    const st = getState();
    const model = st?.model;
    if (!model) return null;
    const exp = model.meta?.export || {};
    const size = exp.size || 1024;

    const oc = document.createElement("canvas");
    oc.width = size;
    oc.height = size;
    const octx = oc.getContext("2d");

    if (!drawFrameToCanvas(octx, animName, time, size, useRestPose, onlyBone)) {
      return null;
    }
    return oc.toDataURL("image/png");
  }

  cv.addEventListener("pointerdown", onPointerDown);
  cv.addEventListener("pointermove", onPointerMove);
  cv.addEventListener("pointerup", onPointerUp);
  cv.addEventListener("pointercancel", onPointerUp);
  cv.addEventListener("pointerleave", onPointerLeave);
  cv.addEventListener("wheel", onWheel, { passive: false });
  cv.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("resize", resize);

  if (typeof ResizeObserver !== "undefined" && cvWrap) {
    new ResizeObserver(() => resize()).observe(cvWrap);
  }

  function startCalibrate(boneName) {
    if (!boneName) return;
    calib = { bone: boneName, gripLocal: null, cursor: null };
    updateCursor(getState());
    requestDraw();
  }

  function cancelCalibrate() {
    if (!calib) return false;
    calib = null;
    updateCursor(getState());
    requestDraw();
    return true;
  }

  return {
    resize,
    draw,
    zoomAt,
    zoomFit,
    focusBone,
    clearAlphaCache,
    getZoom: () => ZOOM,
    drawFrameToCanvas,
    renderExport,
    startCalibrate,
    cancelCalibrate,
    isCalibrating: () => !!calib,
  };
}
