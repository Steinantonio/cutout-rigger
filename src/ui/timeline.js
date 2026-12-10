// HiDPI interactive keyframe timeline & scrubber canvas (zero dependencies)

import { isSep, spinsOf } from "../core/pose.js";

const PAD_L = 16;
const PAD_R = 16;
const KEY_HIT_R = 11;
const DRAG_THRESHOLD = 2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createTimeline({ tl, tlWrap, getState, callbacks = {} }) {
  const ctx = tl.getContext("2d");

  let W = Math.max(200, tlWrap?.clientWidth || tl.width || 800);
  let H = Math.max(44, tlWrap?.clientHeight || tl.height || 54);
  let DPR = Math.min(window.devicePixelRatio || 1, 2);

  let hoverIdx = -1;
  let drag = null;

  const trackW = () => Math.max(40, W - PAD_L - PAD_R);
  const trackY = () => Math.round(H * 0.54);
  const uToX = u => PAD_L + clamp(u, 0, 1) * trackW();
  const xToU = x => clamp((x - PAD_L) / trackW(), 0, 1);

  function drawDiamond(cx, cy, r, fill, stroke, lineWidth = 1.5) {
    ctx.beginPath();
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r, cy);
    ctx.lineTo(cx, cy + r);
    ctx.lineTo(cx - r, cy);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }

  function draw() {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = "#110e14";
    ctx.fillRect(0, 0, W, H);

    const st = getState();
    const model = st?.model;
    const A = model && st.curAnim ? model.anims[st.curAnim] : null;
    const ty = trackY();
    const tw = trackW();

    // Time grid ticks (10 subdivisions; major ticks at 0, 25%, 50%, 75%, 100%)
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      const x = Math.round(uToX(u)) + 0.5;
      const major = i % 5 === 0;
      ctx.strokeStyle = major ? "#3a3144" : "#221c29";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, major ? 15 : 21);
      ctx.lineTo(x, H - 12);
      ctx.stroke();

      if (major && A) {
        const sec = (u * A.dur).toFixed(2) + "s";
        ctx.fillStyle = "#817791";
        ctx.font = "9px monospace";
        const twText = ctx.measureText(sec).width;
        const lx = i === 0 ? x - 2 : i === 20 ? x - twText + 2 : x - twText * 0.5;
        ctx.fillText(sec, lx, H - 2);
      }
    }

    // Track rail
    ctx.fillStyle = "#262030";
    ctx.fillRect(PAD_L, ty - 2, tw, 4);

    if (!A) return;

    const selBone = st.selBone;

    if (A.physics) {
      ctx.fillStyle = "#9588a8";
      ctx.font = "11px system-ui, sans-serif";
      const msg = "physics clip (procedural scatter — drag to scrub)";
      const mw = ctx.measureText(msg).width;
      ctx.fillText(msg, Math.max(PAD_L, (W - mw) * 0.5), ty - 6);
    } else if (Array.isArray(A.keys) && A.keys.length) {
      const K = A.keys;
      const spins = selBone ? spinsOf(model, st.curAnim, selBone) : [];
      const spinKeys = new Set();

      // Spin warning highlight bars on track
      for (const [i0, i1] of spins) {
        spinKeys.add(i1);
        const x0 = uToX(K[i0].u);
        const x1 = uToX(K[i1].u);
        ctx.fillStyle = "rgba(255, 82, 82, 0.45)";
        ctx.fillRect(Math.min(x0, x1), ty - 3, Math.abs(x1 - x0), 6);
      }

      const isSelKey = i => i === st.selKey || K[i] === st.selKey;
      // Draw keyframe diamonds (selected drawn last so it sits on top)
      const order = K.map((_, i) => i).sort((a, b) => {
        if (isSelKey(a)) return 1;
        if (isSelKey(b)) return -1;
        return 0;
      });

      for (const i of order) {
        const k = K[i];
        const x = uToX(k.u);
        const isSel = isSelKey(i);
        const isHov = i === hoverIdx;
        const isSpin = spinKeys.has(i);
        const detached = !!(selBone && isSep(model, k.p, selBone));
        const boneKeyed = !!(
          selBone &&
          k.p &&
          k.p[selBone] &&
          Object.keys(k.p[selBone]).length > 0
        );

        let fill = "#6f687a"; // gray = unkeyed
        if (boneKeyed) fill = "#c9a14a"; // gold = bone keyed
        if (detached) fill = "#ff9436"; // orange = detached
        if (isSpin) fill = "#ff5252"; // red = spin warning
        if (isSel) fill = "#ffe14d"; // yellow = selected

        const r = isSel ? 7.5 : isHov ? 7 : 6;
        const stroke = isSel
          ? "#ffffff"
          : isHov
            ? "#d8d0e5"
            : "#110e14";
        drawDiamond(x, ty, r, fill, stroke, isSel ? 1.8 : 1.3);

        // Preserve spin/detach visibility even when selected
        if (isSel && (isSpin || detached)) {
          ctx.beginPath();
          ctx.arc(x, ty, r + 3, 0, Math.PI * 2);
          ctx.strokeStyle = isSpin ? "#ff5252" : "#ff9436";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    // Cyan playhead line
    let u = A.dur > 0 ? st.t / A.dur : 0;
    if (A.loop && (u > 1 || u < 0)) u = ((u % 1) + 1) % 1;
    else u = clamp(u, 0, 1);

    const px = uToX(u);
    ctx.strokeStyle = "#4de2f0";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 13);
    ctx.lineTo(px, H - 10);
    ctx.stroke();

    // Playhead cap triangle
    ctx.fillStyle = "#4de2f0";
    ctx.beginPath();
    ctx.moveTo(px - 4.5, 11);
    ctx.lineTo(px + 4.5, 11);
    ctx.lineTo(px, 17);
    ctx.closePath();
    ctx.fill();

    // Compact header & legend
    ctx.font = "10px monospace";
    const leftInfo = `${st.curAnim}  ${st.t.toFixed(2)}s / ${A.dur.toFixed(2)}s`;
    ctx.fillStyle = "#b5aac4";
    ctx.fillText(leftInfo, PAD_L, 10);

    if (W >= 420 && !A.physics) {
      const items = [
        ["#ffe14d", "sel"],
        ["#ff5252", "spin"],
        ["#ff9436", "sep"],
        ["#c9a14a", "keyed"],
        ["#6f687a", "none"],
      ];
      ctx.font = "9px system-ui, sans-serif";
      let rx = W - PAD_R;
      for (let idx = items.length - 1; idx >= 0; idx--) {
        const [color, label] = items[idx];
        const lw = ctx.measureText(label).width;
        rx -= lw;
        ctx.fillStyle = "#8c829b";
        ctx.fillText(label, rx, 10);
        rx -= 8;
        drawDiamond(rx, 7, 3.5, color, null);
        rx -= 10;
      }
    }
  }

  function canvasXY(e) {
    const r = tl.getBoundingClientRect();
    const sx = r.width > 0 ? W / r.width : 1;
    const sy = r.height > 0 ? H / r.height : 1;
    return [(e.clientX - r.left) * sx, (e.clientY - r.top) * sy];
  }

  function hitKey(mx, my) {
    const st = getState();
    const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
    if (!A || A.physics || !Array.isArray(A.keys) || !A.keys.length) return -1;
    const ty = trackY();
    if (Math.abs(my - ty) > KEY_HIT_R + 4) return -1;

    let best = -1;
    let bestDist = KEY_HIT_R;
    for (let i = 0; i < A.keys.length; i++) {
      const d = Math.abs(mx - uToX(A.keys[i].u));
      const isSel = i === st.selKey || A.keys[i] === st.selKey;
      if (d <= bestDist || (d <= KEY_HIT_R && isSel && d <= bestDist + 2)) {
        best = i;
        bestDist = d;
      }
    }
    return best;
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const st = getState();
    const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
    if (!A) return;

    e.preventDefault();
    try { tl.setPointerCapture(e.pointerId); } catch {}
    const [mx, my] = canvasXY(e);
    const ki = hitKey(mx, my);

    if (ki >= 0) {
      const K = A.keys;
      const keyObj = K[ki];
      callbacks.onSelectKey?.(ki);
      if (ki > 0 && ki < K.length - 1) {
        const mid = (K[ki - 1].u + K[ki + 1].u) * 0.5;
        drag = {
          kind: "key",
          pointerId: e.pointerId,
          keyObj,
          minU: Math.min(mid, K[ki - 1].u + 0.005),
          maxU: Math.max(mid, K[ki + 1].u - 0.005),
          startX: mx,
          moved: false,
        };
      } else {
        drag = { kind: "pin", pointerId: e.pointerId };
      }
      draw();
      return;
    }

    drag = { kind: "scrub", pointerId: e.pointerId };
    callbacks.onScrub?.(xToU(mx));
  }

  function onPointerMove(e) {
    const [mx, my] = canvasXY(e);

    if (!drag) {
      const st = getState();
      const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
      const nextHover = hitKey(mx, my);
      if (nextHover !== hoverIdx) {
        hoverIdx = nextHover;
        draw();
      }
      if (A && !A.physics && nextHover > 0 && nextHover < A.keys.length - 1) {
        tl.style.cursor = "ew-resize";
      } else {
        tl.style.cursor = "pointer";
      }
      return;
    }

    if (e.pointerId !== drag.pointerId) return;

    if (drag.kind === "scrub") {
      callbacks.onScrub?.(xToU(mx));
      return;
    }

    if (drag.kind === "key") {
      if (!drag.moved && Math.abs(mx - drag.startX) < DRAG_THRESHOLD) return;
      if (!drag.moved) {
        drag.moved = true;
        callbacks.onMoveKeyStart?.(drag.keyObj);
      }
      const newU = +clamp(xToU(mx), drag.minU, drag.maxU).toFixed(3);
      drag.keyObj.u = newU;
      callbacks.onMoveKey?.(drag.keyObj, newU);
      draw();
    }
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    try { tl.releasePointerCapture(e.pointerId); } catch {}
    const finished = drag;
    drag = null;
    if (finished.kind === "key" && finished.moved) {
      callbacks.onMoveKeyEnd?.(finished.keyObj);
    }
  }

  function onPointerLeave() {
    if (!drag && hoverIdx !== -1) {
      hoverIdx = -1;
      draw();
    }
  }

  let resizeRaf = 0;
  function resize() {
    const r = tlWrap.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const nextW = Math.max(120, Math.round(r.width));
    const nextH = Math.max(40, Math.round(r.height));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.round(nextW * nextDpr);
    const bh = Math.round(nextH * nextDpr);
    if (nextW === W && nextH === H && nextDpr === DPR && tl.width === bw && tl.height === bh) return;
    W = nextW;
    H = nextH;
    DPR = nextDpr;
    tl.width = bw;
    tl.height = bh;
    if (!resizeRaf) {
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        draw();
      });
    }
  }

  tl.addEventListener("pointerdown", onPointerDown);
  tl.addEventListener("pointermove", onPointerMove);
  tl.addEventListener("pointerup", onPointerUp);
  tl.addEventListener("pointercancel", onPointerUp);
  tl.addEventListener("pointerleave", onPointerLeave);
  window.addEventListener("resize", resize);

  if (typeof ResizeObserver !== "undefined" && tlWrap) {
    new ResizeObserver(() => resize()).observe(tlWrap);
  }

  return { resize, draw };
}
