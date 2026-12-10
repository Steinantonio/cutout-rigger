// 2D affine matrix math, TRS decomposition, and easing curves (zero dependencies)

export const ID = [1, 0, 0, 1, 0, 0];

export const clone = o => JSON.parse(JSON.stringify(o));

export const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

export const T = (x, y) => [1, 0, 0, 1, x, y];

export const R = deg => {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, s, -s, c, 0, 0];
};

export const S = k => [k, 0, 0, k, 0, 0];

export const apply = (m, x, y) => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

export const invLin = (m, x, y) => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return [0, 0];
  return [(m[3] * x - m[2] * y) / det, (-m[1] * x + m[0] * y) / det];
};

export const nearEquiv = (v, ref) =>
  ref === null || ref === undefined
    ? v
    : +(v - 360 * Math.round((v - ref) / 360)).toFixed(2);

export function boneWorldTRS(W_n, bone) {
  const [wx, wy] = apply(W_n, bone.pivot[0], bone.pivot[1]);
  const wr = (Math.atan2(W_n[1], W_n[0]) * 180) / Math.PI;
  const ws = Math.hypot(W_n[0], W_n[1]);
  return { wx, wy, wr, ws };
}

export function localChannelsFromWorld(W_parent, W_target, bone, refR = null) {
  const { wx, wy, wr, ws } = boneWorldTRS(W_target, bone);
  const [plx, ply] = invLin(W_parent, wx - W_parent[4], wy - W_parent[5]);
  const pr = (Math.atan2(W_parent[1], W_parent[0]) * 180) / Math.PI;
  const ps = Math.hypot(W_parent[0], W_parent[1]) || 1;
  let r = wr - pr - bone.rest.r;
  if (refR !== null) r = nearEquiv(r, refR);
  return {
    x: +(plx - bone.pos[0]).toFixed(2),
    y: +(ply - bone.pos[1]).toFixed(2),
    r: +r.toFixed(2),
    s: +((ws / ps) / (bone.rest.s || 1)).toFixed(3),
  };
}

export const EASE = {
  linear: t => t,
  inQuad: t => t * t,
  outQuad: t => 1 - (1 - t) * (1 - t),
  outCubic: t => 1 - Math.pow(1 - t, 3),
  inOutCubic: t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  inOutSine: t => -(Math.cos(Math.PI * t) - 1) / 2,
  outBack: t => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  },
};
EASE.easeInOut = EASE.inOutCubic;
EASE.back = EASE.outBack;

export const EASE_NAMES = [
  "linear",
  "easeInOut",
  "back",
  "inOutSine",
  "inQuad",
  "outQuad",
  "outCubic",
  "inOutCubic",
  "outBack",
];
