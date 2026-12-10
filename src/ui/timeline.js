// HiDPI interactive keyframe timeline & scrubber canvas (zero dependencies)

import { isSep, spinsOf } from "../core/pose.js";

const PAD_L = 16;
const PAD_R = 16;
const LABEL_W = 92;
const HEADER_H = 20;
const ROW_H = 16;
const KEY_HIT_R = 11;
const DOPE_HIT_R = 8;
const DRAG_THRESHOLD = 2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createTimeline({ tl, tlWrap, getState, callbacks = {} }) {
  const ctx = tl.getContext("2d");

  let W = Math.max(200, tlWrap?.clientWidth || tl.width || 800);
  let H = Math.max(44, tlWrap?.clientHeight || tl.height || 54);
  let DPR = Math.min(window.devicePixelRatio || 1, 2);

  let hoverIdx = -1;
  let hoverBone = null;
  let scrollY = 0;
  let drag = null;

  const isDope = st => !!st?.dopeSheet;
  const trackLeft = dope => (dope ? LABEL_W + 10 : PAD_L);
  const trackW = (dope = false) => Math.max(40, W - trackLeft(dope) - PAD_R);
  const trackY = () => Math.round(H * 0.54);
  const uToX = (u, dope = false) => trackLeft(dope) + clamp(u, 0, 1) * trackW(dope);
  const xToU = (x, dope = false) => clamp((x - trackLeft(dope)) / trackW(dope), 0, 1);

  const boneHasKeys = (k, boneName) =>
    !!(k && k.p && k.p[boneName] && Object.keys(k.p[boneName]).length > 0);

  function getDopeBones(st, A) {
    const model = st?.model;
    if (!model?.bones) return [];
    const active = new Set();
    if (A && !A.physics && Array.isArray(A.keys)) {
      for (const k of A.keys) {
        if (!k?.p) continue;
        for (const n in k.p) {
          if (model.bones[n] && boneHasKeys(k, n)) active.add(n);
        }
      }
    }
    if (st.selBone && model.bones[st.selBone]) active.add(st.selBone);
    const list = Object.keys(model.bones).filter(n => active.has(n));
    return list.length ? list : Object.keys(model.bones);
  }

  function trimLabel(text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(out + "…").width > maxW) {
      out = out.slice(0, -1);
    }
    return out + "…";
  }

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

  function drawDopeSheet(st, model, A) {
    const bodyH = Math.max(0, H - HEADER_H);
    const leftX = trackLeft(true);

    // Header background
    ctx.fillStyle = "#17131d";
    ctx.fillRect(0, 0, W, HEADER_H);
    ctx.fillStyle = "#141019";
    ctx.fillRect(0, HEADER_H, LABEL_W, bodyH);

    // Vertical time grid ticks in header & body
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      const x = Math.round(uToX(u, true)) + 0.5;
      const major = i % 5 === 0;

      ctx.strokeStyle = major ? "#3a3144" : "#221c29";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, major ? 11 : 14);
      ctx.lineTo(x, HEADER_H);
      ctx.stroke();

      ctx.strokeStyle = major ? "#262030" : "#1a1521";
      ctx.beginPath();
      ctx.moveTo(x, HEADER_H);
      ctx.lineTo(x, H);
      ctx.stroke();

      if (major && A) {
        const sec = (u * A.dur).toFixed(2) + "s";
        ctx.fillStyle = "#817791";
        ctx.font = "9px monospace";
        const twText = ctx.measureText(sec).width;
        const lx = i === 0 ? x - 2 : i === 20 ? x - twText + 2 : x - twText * 0.5;
        ctx.fillText(sec, lx, 10);
      }
    }

    // Header left gutter info
    ctx.font = "10px monospace";
    ctx.fillStyle = "#b5aac4";
    const hdrLabel = A ? `${st.t.toFixed(2)}s/${A.dur.toFixed(2)}s` : "dope sheet";
    ctx.fillText(trimLabel(hdrLabel, LABEL_W - 10), 6, 13);

    // Dividers
    ctx.strokeStyle = "#2c2436";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, HEADER_H - 0.5);
    ctx.lineTo(W, HEADER_H - 0.5);
    ctx.moveTo(LABEL_W + 0.5, 0);
    ctx.lineTo(LABEL_W + 0.5, H);
    ctx.stroke();

    if (!A) return;

    const selBone = st.selBone;
    const bones = getDopeBones(st, A);
    const totalH = bones.length * ROW_H;
    const maxScroll = Math.max(0, totalH - bodyH);
    scrollY = clamp(scrollY, 0, maxScroll);

    // Body rows clipped below header
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, HEADER_H, W, bodyH);
    ctx.clip();

    if (A.physics) {
      ctx.fillStyle = "#9588a8";
      ctx.font = "11px system-ui, sans-serif";
      const msg = "physics clip (procedural scatter — drag to scrub)";
      const mw = ctx.measureText(msg).width;
      ctx.fillText(msg, Math.max(leftX, leftX + (trackW(true) - mw) * 0.5), HEADER_H + Math.min(24, bodyH * 0.5));
    } else if (bones.length) {
      const K = Array.isArray(A.keys) ? A.keys : [];
      const isSelKey = i => i === st.selKey || K[i] === st.selKey;
      const keyOrder = K.map((_, i) => i).sort((a, b) => {
        if (isSelKey(a)) return 1;
        if (isSelKey(b)) return -1;
        return 0;
      });

      const r0 = Math.max(0, Math.floor(scrollY / ROW_H));
      const r1 = Math.min(bones.length - 1, Math.ceil((scrollY + bodyH) / ROW_H));

      for (let r = r0; r <= r1; r++) {
        const boneName = bones[r];
        const ry = HEADER_H + r * ROW_H - scrollY;
        const cy = ry + ROW_H * 0.5;
        const isSelRow = boneName === selBone;
        const isHovRow = boneName === hoverBone;

        // Row highlight
        if (isSelRow) {
          ctx.fillStyle = "rgba(255, 225, 77, 0.11)";
          ctx.fillRect(0, ry, W, ROW_H);
          ctx.fillStyle = "rgba(255, 225, 77, 0.14)";
          ctx.fillRect(0, ry, LABEL_W, ROW_H);
          ctx.fillStyle = "#ffe14d";
          ctx.fillRect(0, ry, 2, ROW_H);
        } else if (isHovRow) {
          ctx.fillStyle = "rgba(165, 220, 255, 0.06)";
          ctx.fillRect(0, ry, W, ROW_H);
        } else if (r % 2 === 1) {
          ctx.fillStyle = "rgba(255, 255, 255, 0.018)";
          ctx.fillRect(0, ry, W, ROW_H);
        }

        // Row bottom line
        ctx.strokeStyle = "#1d1825";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, ry + ROW_H - 0.5);
        ctx.lineTo(W, ry + ROW_H - 0.5);
        ctx.stroke();

        // Bone label in left gutter
        ctx.font = isSelRow ? "bold 10px system-ui, sans-serif" : "10px system-ui, sans-serif";
        ctx.fillStyle = isSelRow ? "#ffe14d" : isHovRow ? "#dce8f5" : "#9c91ad";
        ctx.fillText(trimLabel(boneName, LABEL_W - 10), 6, cy + 3.5);

        if (!K.length) continue;

        // Spin warning spans for this bone
        const spins = spinsOf(model, st.curAnim, boneName);
        const spinKeys = new Set();
        for (const [i0, i1] of spins) {
          spinKeys.add(i1);
          const x0 = uToX(K[i0].u, true);
          const x1 = uToX(K[i1].u, true);
          ctx.fillStyle = "rgba(255, 82, 82, 0.35)";
          ctx.fillRect(Math.min(x0, x1), cy - 2, Math.abs(x1 - x0), 4);
        }

        // Keyframe diamonds (and faint dots for unkeyed keys on selected row)
        for (const i of keyOrder) {
          const k = K[i];
          const x = uToX(k.u, true);
          const keyed = boneHasKeys(k, boneName);
          const isSel = isSelKey(i);
          const isHov = i === hoverIdx && boneName === hoverBone;

          if (keyed) {
            const detached = isSep(model, k.p, boneName);
            const isSpin = spinKeys.has(i);

            let fill = "#c9a14a"; // gold = keyed
            if (detached) fill = "#ff9436"; // orange = sep
            if (isSpin) fill = "#ff5252"; // red = spin
            if (isSel && isSelRow) fill = "#ffe14d"; // yellow = selected key & selected bone

            const rad = isSel && isSelRow ? 5.2 : isHov ? 5 : 4.2;
            const stroke =
              isSel && isSelRow
                ? "#ffffff"
                : isHov
                  ? "#d8d0e5"
                  : "#110e14";
            drawDiamond(x, cy, rad, fill, stroke, isSel && isSelRow ? 1.5 : 1.1);

            if (isSel && isSelRow && (isSpin || detached)) {
              ctx.beginPath();
              ctx.arc(x, cy, rad + 2.4, 0, Math.PI * 2);
              ctx.strokeStyle = isSpin ? "#ff5252" : "#ff9436";
              ctx.lineWidth = 1.3;
              ctx.stroke();
            }
          } else if (isSelRow) {
            ctx.beginPath();
            ctx.arc(x, cy, isSel ? 2.8 : isHov ? 2.6 : 2.1, 0, Math.PI * 2);
            ctx.fillStyle = isSel ? "#b5aac4" : isHov ? "#8c829b" : "#4d4559";
            ctx.fill();
          }
        }
      }

      // Subtle vertical scrollbar thumb on far right when scrollable
      if (maxScroll > 0 && bodyH > 12) {
        const thumbH = Math.max(14, (bodyH / totalH) * bodyH);
        const thumbY = HEADER_H + (scrollY / maxScroll) * (bodyH - thumbH);
        ctx.fillStyle = "rgba(181, 170, 196, 0.28)";
        ctx.fillRect(W - 4, thumbY, 3, thumbH);
      }
    }

    ctx.restore();

    // Cyan playhead spanning header & all rows
    let u = A.dur > 0 ? st.t / A.dur : 0;
    if (A.loop && (u > 1 || u < 0)) u = ((u % 1) + 1) % 1;
    else u = clamp(u, 0, 1);

    const px = uToX(u, true);
    ctx.strokeStyle = "#4de2f0";
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.moveTo(px, 7);
    ctx.lineTo(px, H);
    ctx.stroke();

    ctx.fillStyle = "#4de2f0";
    ctx.beginPath();
    ctx.moveTo(px - 4.5, 2);
    ctx.lineTo(px + 4.5, 2);
    ctx.lineTo(px, 8);
    ctx.closePath();
    ctx.fill();
  }

  function draw() {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = "#110e14";
    ctx.fillRect(0, 0, W, H);

    const st = getState();
    const model = st?.model;
    const A = model && st.curAnim ? model.anims[st.curAnim] : null;
    if (isDope(st)) {
      drawDopeSheet(st, model, A);
      return;
    }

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

  function hitDopeRow(mx, my, st, A) {
    if (my < HEADER_H || my > H) return null;
    const bones = getDopeBones(st, A);
    if (!bones.length) return null;
    const bodyH = Math.max(0, H - HEADER_H);
    const maxScroll = Math.max(0, bones.length * ROW_H - bodyH);
    scrollY = clamp(scrollY, 0, maxScroll);
    const idx = Math.floor((my - HEADER_H + scrollY) / ROW_H);
    if (idx < 0 || idx >= bones.length) return null;
    return { bone: bones[idx], rowIdx: idx, inGutter: mx <= LABEL_W };
  }

  function hitDopeKey(mx, my, st, A) {
    if (!A || A.physics || !Array.isArray(A.keys) || !A.keys.length) return null;
    if (mx <= LABEL_W || my < HEADER_H) return null;
    const row = hitDopeRow(mx, my, st, A);
    if (!row) return null;

    let best = -1;
    let bestDist = DOPE_HIT_R;
    for (let i = 0; i < A.keys.length; i++) {
      const k = A.keys[i];
      if (!boneHasKeys(k, row.bone) && row.bone !== st.selBone) continue;
      const d = Math.abs(mx - uToX(k.u, true));
      const isSel = i === st.selKey || k === st.selKey;
      if (d <= bestDist || (d <= DOPE_HIT_R && isSel && d <= bestDist + 2)) {
        best = i;
        bestDist = d;
      }
    }
    return best >= 0 ? { keyIdx: best, bone: row.bone } : null;
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const st = getState();
    const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
    if (!A) return;

    e.preventDefault();
    const [mx, my] = canvasXY(e);

    if (isDope(st)) {
      const row = hitDopeRow(mx, my, st, A);
      if (row && row.inGutter) {
        callbacks.onSelectBone?.(row.bone);
        draw();
        return;
      }
      const hit = hitDopeKey(mx, my, st, A);
      if (hit) {
        try { tl.setPointerCapture(e.pointerId); } catch {}
        const K = A.keys;
        const keyObj = K[hit.keyIdx];
        callbacks.onSelectBone?.(hit.bone);
        callbacks.onSelectKey?.(hit.keyIdx);
        if (hit.keyIdx > 0 && hit.keyIdx < K.length - 1) {
          const mid = (K[hit.keyIdx - 1].u + K[hit.keyIdx + 1].u) * 0.5;
          drag = {
            kind: "key",
            dope: true,
            pointerId: e.pointerId,
            keyObj,
            minU: Math.min(mid, K[hit.keyIdx - 1].u + 0.005),
            maxU: Math.max(mid, K[hit.keyIdx + 1].u - 0.005),
            startX: mx,
            moved: false,
          };
        } else {
          drag = { kind: "pin", dope: true, pointerId: e.pointerId };
        }
        draw();
        return;
      }
      if (mx > LABEL_W) {
        try { tl.setPointerCapture(e.pointerId); } catch {}
        drag = { kind: "scrub", dope: true, pointerId: e.pointerId };
        callbacks.onScrub?.(xToU(mx, true));
      }
      return;
    }

    try { tl.setPointerCapture(e.pointerId); } catch {}
    const ki = hitKey(mx, my);

    if (ki >= 0) {
      const K = A.keys;
      const keyObj = K[ki];
      callbacks.onSelectKey?.(ki);
      if (ki > 0 && ki < K.length - 1) {
        const mid = (K[ki - 1].u + K[ki + 1].u) * 0.5;
        drag = {
          kind: "key",
          dope: false,
          pointerId: e.pointerId,
          keyObj,
          minU: Math.min(mid, K[ki - 1].u + 0.005),
          maxU: Math.max(mid, K[ki + 1].u - 0.005),
          startX: mx,
          moved: false,
        };
      } else {
        drag = { kind: "pin", dope: false, pointerId: e.pointerId };
      }
      draw();
      return;
    }

    drag = { kind: "scrub", dope: false, pointerId: e.pointerId };
    callbacks.onScrub?.(xToU(mx, false));
  }

  function onPointerMove(e) {
    const [mx, my] = canvasXY(e);

    if (!drag) {
      const st = getState();
      const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
      if (isDope(st)) {
        const row = hitDopeRow(mx, my, st, A);
        const hit = hitDopeKey(mx, my, st, A);
        const nextHover = hit ? hit.keyIdx : -1;
        const nextBone = row ? row.bone : null;
        if (nextHover !== hoverIdx || nextBone !== hoverBone) {
          hoverIdx = nextHover;
          hoverBone = nextBone;
          draw();
        }
        if (hit && A && !A.physics && hit.keyIdx > 0 && hit.keyIdx < A.keys.length - 1) {
          tl.style.cursor = "ew-resize";
        } else {
          tl.style.cursor = "pointer";
        }
        return;
      }

      const nextHover = hitKey(mx, my);
      if (nextHover !== hoverIdx || hoverBone !== null) {
        hoverIdx = nextHover;
        hoverBone = null;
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
      callbacks.onScrub?.(xToU(mx, !!drag.dope));
      return;
    }

    if (drag.kind === "key") {
      if (!drag.moved && Math.abs(mx - drag.startX) < DRAG_THRESHOLD) return;
      if (!drag.moved) {
        drag.moved = true;
        callbacks.onMoveKeyStart?.(drag.keyObj);
      }
      const newU = +clamp(xToU(mx, !!drag.dope), drag.minU, drag.maxU).toFixed(3);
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
    if (!drag && (hoverIdx !== -1 || hoverBone !== null)) {
      hoverIdx = -1;
      hoverBone = null;
      draw();
    }
  }

  function onWheel(e) {
    const st = getState();
    if (!isDope(st)) return;
    const A = st?.model && st.curAnim ? st.model.anims[st.curAnim] : null;
    const bones = getDopeBones(st, A);
    const bodyH = Math.max(0, H - HEADER_H);
    const maxScroll = Math.max(0, bones.length * ROW_H - bodyH);
    if (maxScroll <= 0) return;
    e.preventDefault();
    const step = Math.sign(e.deltaY) * Math.min(Math.max(ROW_H, Math.abs(e.deltaY) * 0.5), ROW_H * 2.5);
    const nextScroll = clamp(scrollY + step, 0, maxScroll);
    if (nextScroll !== scrollY) {
      scrollY = nextScroll;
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
  tl.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("resize", resize);

  if (typeof ResizeObserver !== "undefined" && tlWrap) {
    new ResizeObserver(() => resize()).observe(tlWrap);
  }

  return { resize, draw };
}
