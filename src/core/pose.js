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
    out[name] = mul(mul(mul(mul(P, T(px, py)), R(r)), S(s)), T(-b.pivot[0], -b.pivot[1]));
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

export function samplePose(model, animName, t) {
  const A = model.anims[animName];
  if (!A || !A.keys || !A.keys.length) return keyPose(model, { p: {} });
  const dur = Number.isFinite(A.dur) && A.dur > 0 ? A.dur : 1;
  let u = t / dur;
  u = A.loop ? ((u % 1) + 1) % 1 : Math.min(Math.max(u, 0), 1);
  const K = A.keys;
  let i = 0;
  while (i < K.length - 2 && u > K[i + 1].u) i++;
  const k0 = K[i];
  const k1 = K[Math.min(i + 1, K.length - 1)];
  const lt = k1.u > k0.u ? Math.min(Math.max((u - k0.u) / (k1.u - k0.u), 0), 1) : 1;
  const e = (EASE[k1.ease || "linear"] || EASE.linear)(lt);
  const a0 = keyPose(model, k0);
  const a1 = keyPose(model, k1);
  const bones = {};
  const z = {};
  const hide = {};
  let W0 = null;
  let W1 = null;

  for (const n in model.bones) {
    const s0 = !!a0.bones[n].sep;
    const s1 = !!a1.bones[n].sep;
    if (s0 !== s1) {
      if (!W0) {
        W0 = worldMatrices(model, a0.bones);
        W1 = worldMatrices(model, a1.bones);
      }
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
        bones[n][c] = a0.bones[n][c] + (a1.bones[n][c] - a0.bones[n][c]) * e;
      }
      if (s0) bones[n].sep = 1;
    }
    z[n] = lt < 0.5 ? a0.z[n] : a1.z[n];
    if (lt < 0.5 ? a0.hide[n] : a1.hide[n]) hide[n] = 1;
  }
  return { bones, z, hide, tint: a0.tint + (a1.tint - a0.tint) * e };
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
