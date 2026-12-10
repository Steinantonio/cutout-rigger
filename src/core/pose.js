// Forward kinematics, pose sampling, cross-key detach interpolation, and parametric physics

import { ID, mul, T, R, S, apply, nearEquiv, boneWorldTRS, EASE } from "./math.js";
import { CH } from "./schema.js";

export const chan = (p, bone, c) => {
  const b = p && p[bone];
  return b && b[c] !== undefined ? b[c] : (c === "s" ? 1 : 0);
};

export const isSep = (model, p, n) => {
  const k = p && p[n];
  if (k && k.sep !== undefined) return !!k.sep;
  return !!(model.bones[n] && model.bones[n].sep);
};

export const isHiddenKey = (p, n) => !!(p && p[n] && p[n].hide);

export const imageBones = model => Object.keys(model.bones).filter(n => model.bones[n].img);

export const childrenOf = (model, parentName) =>
  Object.keys(model.bones).filter(n => model.bones[n].parent === parentName);

export function isDescendant(model, ancestor, candidate) {
  let cur = candidate;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
    cur = model.bones[cur]?.parent || null;
  }
  return false;
}

export function flipM(model, imgSizes, n) {
  const b = model.bones[n];
  if (!b || !b.flip) return ID;
  const sz = imgSizes[b.img] || [0, 0];
  return [-1, 0, 0, 1, sz[0], 0];
}

export function worldMatrices(model, bonesPose) {
  const out = {};
  const B = model.bones;
  const visiting = new Set();

  const get = name => {
    if (out[name]) return out[name];
    const b = B[name];
    if (!b || visiting.has(name)) return ID;
    visiting.add(name);
    const sep = isSep(model, bonesPose, name);
    const P = !sep && b.parent && B[b.parent] ? get(b.parent) : ID;
    const r = b.rest.r + chan(bonesPose, name, "r");
    const s = b.rest.s * chan(bonesPose, name, "s");
    const px = b.pos[0] + chan(bonesPose, name, "x");
    const py = b.pos[1] + chan(bonesPose, name, "y");
    visiting.delete(name);
    if (!sep && b.noInheritRot && b.parent && B[b.parent]) {
      const [wx, wy] = apply(P, px, py);
      const ps = Math.hypot(P[0], P[1]) || 1;
      out[name] = mul(mul(mul(T(wx, wy), R(r)), S(ps * s)), T(-b.pivot[0], -b.pivot[1]));
    } else {
      out[name] = mul(mul(mul(mul(P, T(px, py)), R(r)), S(s)), T(-b.pivot[0], -b.pivot[1]));
    }
    return out[name];
  };

  Object.keys(B).forEach(get);
  return out;
}

export function computeBounds(W, names, imgSizes, model) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  let any = false;
  for (const n of names) {
    const b = model.bones[n];
    if (!b || !b.img || !W[n]) continue;
    const [w, h] = imgSizes[b.img] || [0, 0];
    if (!w || !h) continue;
    any = true;
    for (const [cx, cy] of [[0, 0], [w, 0], [0, h], [w, h]]) {
      const [x, y] = apply(W[n], cx, cy);
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return any ? { x0, y0, x1, y1 } : { x0: -100, y0: -200, x1: 100, y1: 100 };
}

export function computeRestMetrics(model, imgSizes) {
  const restW = worldMatrices(model, {});
  const imgs = imageBones(model);
  const restBounds = computeBounds(restW, imgs, imgSizes, model);
  const floorList = (model.meta?.floorBones || []).filter(n => model.bones[n]?.img);
  const floorBounds = computeBounds(restW, floorList.length ? floorList : imgs, imgSizes, model);
  const floor = floorBounds.y1 - (model.meta?.floorPad ?? 4);
  return { restW, restBounds, floor };
}

export function keyPose(model, K) {
  const bones = {};
  const z = {};
  const hide = {};
  for (const n in model.bones) {
    bones[n] = {};
    for (const c of CH) bones[n][c] = chan(K.p, n, c);
    if (isSep(model, K.p, n)) bones[n].sep = 1;
    z[n] = K.p[n] && K.p[n].z !== undefined ? K.p[n].z : model.bones[n].z;
    if (isHiddenKey(K.p, n)) hide[n] = 1;
  }
  return { bones, z, hide, tint: K.tint || 0 };
}

export function boneDepth(model, name) {
  let d = 0;
  let cur = model.bones[name]?.parent || null;
  const seen = new Set([name]);
  while (cur && model.bones[cur] && !seen.has(cur)) {
    seen.add(cur);
    d++;
    cur = model.bones[cur].parent || null;
  }
  return d;
}

function segmentAtU(K, u) {
  let i = 0;
  while (i < K.length - 2 && u > K[i + 1].u) i++;
  const i1 = Math.min(i + 1, K.length - 1);
  const k0 = K[i];
  const k1 = K[i1];
  const dt = k1.u - k0.u;
  const lt = dt > 1e-6 ? Math.min(Math.max((u - k0.u) / dt, 0), 1) : 1;
  return { i, i1, k0, k1, dt, lt };
}

function hermiteTangent(A, K, idx, bone, c) {
  const n = K.length;
  if (n < 2) return 0;
  const v = i => chan(K[i].p, bone, c);
  // Seamless loop wraparound across u=0 / u=1
  if (A.loop && n >= 3 && (idx === 0 || idx === n - 1)) {
    const uPrev = K[n - 2].u - 1;
    const uNext = K[1].u + 1;
    const span = uNext - uPrev;
    return span > 1e-5 ? (v(1) - v(n - 2)) / span : 0;
  }
  if (idx === 0) {
    const span = K[1].u - K[0].u;
    return span > 1e-5 ? 0.5 * (v(1) - v(0)) / span : 0;
  }
  if (idx === n - 1) {
    const span = K[n - 1].u - K[n - 2].u;
    return span > 1e-5 ? 0.5 * (v(n - 1) - v(n - 2)) / span : 0;
  }
  const span = K[idx + 1].u - K[idx - 1].u;
  return span > 1e-5 ? (v(idx + 1) - v(idx - 1)) / span : 0;
}

function evalChannelSmooth(A, K, seg, bone, c, e, smooth) {
  const v0 = chan(seg.k0.p, bone, c);
  const v1 = chan(seg.k1.p, bone, c);
  const base = v0 + (v1 - v0) * e;
  if (smooth <= 0.001 || K.length < 3 || seg.dt <= 1e-6) return base;

  const s = seg.lt;
  const s2 = s * s;
  const s3 = s2 * s;
  const m0 = hermiteTangent(A, K, seg.i, bone, c) * seg.dt;
  const m1 = hermiteTangent(A, K, seg.i1, bone, c) * seg.dt;
  const spline =
    (2 * s3 - 3 * s2 + 1) * v0 +
    (s3 - 2 * s2 + s) * m0 +
    (-2 * s3 + 3 * s2) * v1 +
    (s3 - s2) * m1;

  const blended = base + (spline - base) * smooth;
  return c === "s" ? Math.max(0.05, blended) : blended;
}

export function samplePose(model, animName, t) {
  const A = model.anims[animName];
  if (!A || !A.keys || !A.keys.length) return keyPose(model, { p: {} });
  const dur = Number.isFinite(A.dur) && A.dur > 0 ? A.dur : 1;
  const normU = time => {
    const raw = time / dur;
    return A.loop ? ((raw % 1) + 1) % 1 : Math.min(Math.max(raw, 0), 1);
  };

  const K = A.keys;
  const smooth = Math.min(1, Math.max(0, Number(A.smooth) || 0));
  const overlap = Math.min(1, Math.max(0, Number(A.overlap) || 0));

  const uBase = normU(t);
  const baseSeg = segmentAtU(K, uBase);
  const eBase = (EASE[baseSeg.k1.ease || "linear"] || EASE.linear)(baseSeg.lt);
  const a0Base = keyPose(model, baseSeg.k0);
  const a1Base = keyPose(model, baseSeg.k1);

  const bones = {};
  const z = {};
  const hide = {};
  let W0Base = null;
  let W1Base = null;

  for (const n in model.bones) {
    const lag = overlap > 0.001 ? boneDepth(model, n) * overlap * 0.04 : 0;
    const useDelayed = lag > 1e-5;
    const seg = useDelayed ? segmentAtU(K, normU(t - lag)) : baseSeg;
    const e = useDelayed ? (EASE[seg.k1.ease || "linear"] || EASE.linear)(seg.lt) : eBase;
    const s0 = isSep(model, seg.k0.p, n);
    const s1 = isSep(model, seg.k1.p, n);

    if (s0 !== s1) {
      const a0 = useDelayed ? keyPose(model, seg.k0) : a0Base;
      const a1 = useDelayed ? keyPose(model, seg.k1) : a1Base;
      const W0 = useDelayed ? worldMatrices(model, a0.bones) : (W0Base || (W0Base = worldMatrices(model, a0Base.bones)));
      const W1 = useDelayed ? worldMatrices(model, a1.bones) : (W1Base || (W1Base = worldMatrices(model, a1Base.bones)));
      const b = model.bones[n];
      const t0 = boneWorldTRS(W0[n], b);
      const t1 = boneWorldTRS(W1[n], b);
      const wr1 = nearEquiv(t1.wr, t0.wr);
      const wx = t0.wx + (t1.wx - t0.wx) * e;
      const wy = t0.wy + (t1.wy - t0.wy) * e;
      const wr = t0.wr + (wr1 - t0.wr) * e;
      const ws = t0.ws + (t1.ws - t0.ws) * e;
      bones[n] = {
        sep: 1,
        x: wx - b.pos[0],
        y: wy - b.pos[1],
        r: wr - b.rest.r,
        s: ws / (b.rest.s || 1),
      };
    } else {
      bones[n] = {};
      for (const c of CH) {
        bones[n][c] = evalChannelSmooth(A, K, seg, n, c, e, smooth);
      }
      if (s0) bones[n].sep = 1;
    }

    const z0 = seg.k0.p[n]?.z !== undefined ? seg.k0.p[n].z : model.bones[n].z;
    const z1 = seg.k1.p[n]?.z !== undefined ? seg.k1.p[n].z : model.bones[n].z;
    z[n] = seg.lt < 0.5 ? z0 : z1;
    if (seg.lt < 0.5 ? isHiddenKey(seg.k0.p, n) : isHiddenKey(seg.k1.p, n)) hide[n] = 1;
  }
  return { bones, z, hide, tint: a0Base.tint + (a1Base.tint - a0Base.tint) * eBase };
}

// Generic physics scatter (works for any rig regardless of bone names)
export function physicsPose(model, animName, t, restW, floor, imgSizes) {
  const A = model.anims[animName];
  const cfg = (A && A.physicsConfig) || {};
  const W = restW || worldMatrices(model, {});
  const imgs = imageBones(model);
  const bnd = computeBounds(W, imgs, imgSizes, model);
  const cxAll = (bnd.x0 + bnd.x1) / 2;
  const hAll = Math.max(1, bnd.y1 - bnd.y0);

  let seed = cfg.seed || 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const z = {};

  const parts = imgs.map(n => {
    const m = W[n];
    const [w, h] = imgSizes[model.bones[n].img] || [40, 40];
    const cx = w / 2;
    const cy = h / 2;
    const [x, y] = apply(m, cx, cy);
    const normY = (y - bnd.y0) / hAll; // 0 = top, 1 = bottom
    const dirX = x - cxAll;
    z[n] = model.bones[n].z;
    return {
      n, cx, cy, x, y,
      a: Math.atan2(m[1], m[0]),
      s: Math.hypot(m[0], m[1]),
      vx: dirX * 0.9 + (rnd() - 0.5) * 140,
      vy: -240 * (1 - normY) + (rnd() - 0.5) * 90,
      va: (rnd() - 0.5) * 8,
      delay: Math.max(0, normY * 0.36),
      hw: w / 2,
      hh: h / 2,
    };
  });

  const dt = 1 / 120;
  const maxSteps = 1200; // cap at 10s of sim so extreme/looping t never hangs
  const steps = Math.min(maxSteps, Math.floor(Math.max(0, Number.isFinite(t) ? t : 0) / dt));
  const G = cfg.gravity || 2600;
  for (let k = 0; k < steps; k++) {
    const time = k * dt;
    for (const p of parts) {
      if (time < p.delay) continue;
      p.vy += G * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.a += p.va * dt;
      const c = Math.cos(p.a);
      const s = Math.sin(p.a);
      const low = p.s * (Math.abs(s * p.hw) + Math.abs(c * p.hh));
      if (p.y + low > floor) {
        p.y = floor - low;
        if (p.vy > 0) p.vy *= -0.25;
        p.vx *= 0.72;
        p.va *= 0.6;
        const flat = p.hw > p.hh ? 0 : Math.PI / 2;
        const d = (((p.a - flat) % Math.PI) + Math.PI * 1.5) % Math.PI - Math.PI / 2;
        p.a -= d * 0.08;
        if (Math.abs(p.vy) < 25 && Math.abs(p.vx) < 8) {
          p.vy = 0;
          p.va *= 0.5;
        }
      }
    }
  }

  const world = {};
  for (const p of parts) {
    const c = Math.cos(p.a) * p.s;
    const s = Math.sin(p.a) * p.s;
    const m = [c, s, -s, c, 0, 0];
    const [ox, oy] = apply(m, p.cx, p.cy);
    m[4] = p.x - ox;
    m[5] = p.y - oy;
    world[p.n] = m;
  }
  return { world, z, hide: {}, tint: 0 };
}

export function getPose(model, animName, t, restW, floor, imgSizes) {
  const A = model.anims[animName];
  if (!A) return keyPose(model, { p: {} });
  return A.physics ? physicsPose(model, animName, t, restW, floor, imgSizes) : samplePose(model, animName, t);
}

// Automatic radial spread offset based on rest bounds (works for any rig)
export function spreadOffsetForBone(model, boneName, restW, restBounds, spread) {
  if (spread <= 0.001 || !restW || !restBounds || !restW[boneName]) return [0, 0];
  const b = model.bones[boneName];
  if (!b || !b.parent) return [0, 0];
  const cx = (restBounds.x0 + restBounds.x1) / 2;
  const cy = (restBounds.y0 + restBounds.y1) / 2;
  const figSpan = Math.max(200, Math.hypot(restBounds.x1 - restBounds.x0, restBounds.y1 - restBounds.y0));
  const [bx, by] = apply(restW[boneName], b.pivot[0], b.pivot[1]);
  const dx = bx - cx;
  const dy = by - cy;
  const len = Math.hypot(dx, dy);
  if (len < 1) return [0, 0];
  const depthScale = 0.28 + 0.55 * (len / (figSpan * 0.5));
  const dist = spread * figSpan * 0.22 * depthScale;
  return [(dx / len) * dist, (dy / len) * dist];
}

export function neighbourR(model, animName, keyObj, boneName) {
  const K = model.anims[animName]?.keys;
  const i = K ? K.indexOf(keyObj) : -1;
  if (i < 0 || K.length < 2) return null;
  return chan(K[i > 0 ? i - 1 : 1].p, boneName, "r");
}

export function spinsOf(model, animName, boneName) {
  const K = model.anims[animName]?.keys || [];
  const out = [];
  for (let i = 1; i < K.length; i++) {
    const d = chan(K[i].p, boneName, "r") - chan(K[i - 1].p, boneName, "r");
    if (Math.abs(d) > 180) out.push([i - 1, i, d]);
  }
  return out;
}

export function boneFxFilter(fx) {
  if (!fx || typeof fx !== "object") return "none";
  const parts = [];
  if (fx.bri !== undefined && Math.abs(fx.bri - 100) > 0.5) parts.push(`brightness(${fx.bri}%)`);
  if (fx.con !== undefined && Math.abs(fx.con - 100) > 0.5) parts.push(`contrast(${fx.con}%)`);
  if (fx.sat !== undefined && Math.abs(fx.sat - 100) > 0.5) parts.push(`saturate(${fx.sat}%)`);
  if (fx.hue !== undefined && Math.abs(fx.hue) > 0.5) parts.push(`hue-rotate(${fx.hue}deg)`);
  return parts.length ? parts.join(" ") : "none";
}

export function calibrateBoneFromGripTip(bone, Wparent, gripLocal, tipLocal, refSpec = null) {
  if (!bone || !gripLocal || !tipLocal) return null;
  const dx = tipLocal[0] - gripLocal[0];
  const dy = tipLocal[1] - gripLocal[1];
  const imgLen = Math.hypot(dx, dy);
  if (!Number.isFinite(imgLen) || imgLen < 2) return null;

  const imgAng = (Math.atan2(dy, dx) * 180) / Math.PI;
  const P = Wparent || ID;
  const pr = bone.noInheritRot ? 0 : (Math.atan2(P[1], P[0]) * 180) / Math.PI;
  const ps = Math.hypot(P[0], P[1]) || 1;

  const targetWorldAng =
    refSpec && Number.isFinite(refSpec.worldAng) ? refSpec.worldAng : -115;
  const targetWorldLen =
    refSpec && Number.isFinite(refSpec.worldLen) && refSpec.worldLen > 10
      ? refSpec.worldLen
      : ps * (bone.rest?.s || 1) * imgLen;

  const nextPivot = [+gripLocal[0].toFixed(1), +gripLocal[1].toFixed(1)];
  const nextRestR = +nearEquiv(targetWorldAng - pr - imgAng, bone.rest?.r || 0).toFixed(2);
  const nextRestS = +Math.min(4, Math.max(0.1, targetWorldLen / (ps * imgLen))).toFixed(3);

  return {
    pivot: nextPivot,
    restR: nextRestR,
    restS: nextRestS,
    worldAng: +targetWorldAng.toFixed(2),
    worldLen: +targetWorldLen.toFixed(2),
    tipLocal: [+tipLocal[0].toFixed(1), +tipLocal[1].toFixed(1)],
  };
}
