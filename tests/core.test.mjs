import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ID, T, R, S, mul, apply, invLin, nearEquiv, boneWorldTRS, localChannelsFromWorld, EASE } from "../src/core/math.js";
import { normalizeProject, createModelFromParts, createStarterProject } from "../src/core/schema.js";
import {
  worldMatrices,
  keyPose,
  samplePose,
  physicsPose,
  computeRestMetrics,
  isDescendant,
  flipM,
  spreadOffsetForBone,
  spinsOf,
  neighbourR,
  boneFxFilter,
  calibrateBoneFromGripTip,
} from "../src/core/pose.js";
import { findAlphaIslands } from "../src/io/slicer.js";
import { buildRigPack, importFromFiles } from "../src/io/storage.js";
import { extractJsonFromReply, validateClipPatch, validateHierarchyPatch } from "../src/io/ai-assist.js";
import { quantizeTime, getChainForBone, solveTwoBoneIK, computeFloorPinDeltaY } from "../src/core/ik.js";
import { computeSheetLayout, buildRuntimeJson, buildDragonBonesJson, renderSpritesheet } from "../src/io/exporters.js";
import { packCreatureFolder } from "../scripts/pack-rig.mjs";

test("math edge cases: singular invLin, nearEquiv, zero-scale localChannelsFromWorld, EASE endpoints", () => {
  const sing = invLin([0, 0, 0, 0, 5, 6], 10, 20);
  assert.deepEqual(sing, [0, 0]);
  assert.ok(sing.every(Number.isFinite));

  assert.equal(nearEquiv(350, 0), -10);
  assert.equal(nearEquiv(-350, 0), 10);
  assert.equal(nearEquiv(45, null), 45);
  assert.equal(nearEquiv(45, undefined), 45);

  const zeroBone = { pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 0 } };
  const loc = localChannelsFromWorld([0, 0, 0, 0, 0, 0], ID, zeroBone);
  assert.ok(Object.values(loc).every(Number.isFinite));

  for (const [name, fn] of Object.entries(EASE)) {
    assert.ok(Math.abs(fn(0)) < 1e-6, `${name}(0) !== 0`);
    assert.ok(Math.abs(fn(1) - 1) < 1e-6, `${name}(1) !== 1`);
  }
});

test("normalizeProject imports legacy rig-v2 format and sanitizes malformed inputs", () => {
  const legacy = {
    rig: {
      bones: {
        torso: { parent: "root", img: "ribcage", pivot: [NaN, 100], pos: [10, "bad"], rest: { r: "x", s: -2 }, z: NaN },
        upperArmL: { parent: "torso", img: "armL", pivot: [20, 20], pos: [80, 30], rest: { r: -10, s: 1 }, z: 3 },
        upperArmR: { parent: "torso", img: "armR", pivot: [20, 20], pos: [20, 30], rest: { r: 10, s: 1 }, z: 6 },
        brokenNull: null,
      },
    },
    anims: {
      idle: { dur: -5, loop: true, keys: [{ u: 2, p: {} }, { u: -1, p: {} }] },
      corrupt: null,
    },
  };
  const m = normalizeProject(legacy, "boss");
  assert.equal(m.version, 3);
  assert.equal(m.meta.name, "boss");
  assert.ok(m.bones.root);
  assert.deepEqual(m.bones.torso.pivot, [0, 100]);
  assert.deepEqual(m.bones.torso.pos, [10, 0]);
  assert.equal(m.bones.torso.rest.r, 0);
  assert.equal(m.bones.torso.rest.s, 1);
  assert.equal(m.anims.idle.dur, 1.0);
  assert.equal(m.anims.idle.keys[0].u, 0);
  assert.equal(m.anims.idle.keys[1].u, 1);
  assert.equal(m.anims.corrupt, undefined);
  assert.deepEqual(m.meta.swapPairs, [["upperArmL", "upperArmR"]]);
});

test("worldMatrices terminates cleanly on dangling parents and bone cycles", () => {
  const m = normalizeProject({
    bones: {
      root: { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 },
      a: { parent: "b", img: null, pivot: [0, 0], pos: [10, 0], rest: { r: 0, s: 1 }, z: 1 },
      b: { parent: "a", img: null, pivot: [0, 0], pos: [0, 10], rest: { r: 0, s: 1 }, z: 2 },
      orphan: { parent: "missingParent", img: null, pivot: [0, 0], pos: [5, 5], rest: { r: 0, s: 1 }, z: 3 },
    },
    anims: {},
  });
  const W = worldMatrices(m, {});
  for (const k of ["root", "a", "b", "orphan"]) {
    assert.ok(W[k].every(Number.isFinite));
  }
});

test("createModelFromParts handles duplicate, special-char, and empty lists", () => {
  const empty = createModelFromParts("empty", []);
  assert.ok(empty.bones.root);
  const dup = createModelFromParts("hero", [
    { name: "arm L!.png", w: 50, h: 80 },
    { name: "arm L!.png", w: 50, h: 80 },
  ]);
  assert.ok(dup.bones.arm_L_);
  assert.ok(dup.bones.arm_L__2);
});

test("detach & re-attach round-trip preserves exact world matrices", () => {
  const m = createStarterProject();
  const k1 = structuredClone(m.anims.strike.keys[1]);
  const Wbefore = worldMatrices(m, keyPose(m, k1).bones);
  const bone = m.bones.forearmR;

  const locWorld = localChannelsFromWorld(ID, Wbefore.forearmR, bone);
  k1.p.forearmR = { ...locWorld, sep: 1 };
  const Wdetached = worldMatrices(m, keyPose(m, k1).bones);

  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(Wbefore.forearmR[i] - Wdetached.forearmR[i]) < 0.05);
    assert.ok(Math.abs(Wbefore.blade[i] - Wdetached.blade[i]) < 0.05);
  }

  const locBack = localChannelsFromWorld(Wdetached.upperArmR, Wdetached.forearmR, bone);
  k1.p.forearmR = { ...locBack };
  const Wre = worldMatrices(m, keyPose(m, k1).bones);
  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(Wbefore.forearmR[i] - Wre.forearmR[i]) < 0.05);
  }
});

test("cross-key attached <-> detached interpolation continuity at endpoints and midpoint", () => {
  const m = createStarterProject();
  const k0 = m.anims.strike.keys[0];
  const k1 = m.anims.strike.keys[1];
  const W0 = worldMatrices(m, keyPose(m, k0).bones);
  const W1 = worldMatrices(m, keyPose(m, k1).bones);
  const loc = localChannelsFromWorld(ID, W1.forearmR, m.bones.forearmR);
  k1.p.forearmR = { ...loc, x: loc.x + 120, y: loc.y - 40, sep: 1 };

  const at0 = samplePose(m, "strike", 0);
  const Wat0 = worldMatrices(m, at0.bones);
  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(Wat0.forearmR[i] - W0.forearmR[i]) < 0.05);
  }

  const mid = samplePose(m, "strike", 0.15);
  assert.equal(mid.bones.forearmR.sep, 1);
  const Wmid = worldMatrices(m, mid.bones);
  assert.ok(Wmid.forearmR.every(Number.isFinite));
  assert.ok(Wmid.blade.every(Number.isFinite));
});

test("pose helpers: samplePose boundaries, spinsOf, neighbourR, spreadOffsetForBone, flipM, physicsPose cap", () => {
  const m = createStarterProject();
  // Boundary sampling for loop & non-loop & invalid dur
  assert.ok(worldMatrices(m, samplePose(m, "idle", -1).bones).torso.every(Number.isFinite));
  assert.ok(worldMatrices(m, samplePose(m, "strike", 99).bones).torso.every(Number.isFinite));
  m.anims.idle.dur = 0;
  assert.ok(worldMatrices(m, samplePose(m, "idle", 0.5).bones).torso.every(Number.isFinite));

  // spinsOf & neighbourR
  m.anims.strike.keys[1].p.head = { r: 220 };
  const sp = spinsOf(m, "strike", "head");
  assert.ok(sp.length >= 1);
  assert.equal(neighbourR(m, "strike", m.anims.strike.keys[1], "head"), 0);

  // flipM & spreadOffsetForBone
  const sizes = { pelvis: [120, 84], torso: [140, 164], head: [108, 114], upperArm: [48, 124], forearm: [42, 122], femur: [52, 136], shin: [48, 142], blade: [44, 174] };
  m.bones.upperArmL.flip = true;
  assert.deepEqual(flipM(m, sizes, "upperArmL"), [-1, 0, 0, 1, 48, 0]);
  assert.deepEqual(flipM(m, sizes, "upperArmR"), ID);

  const { restW, restBounds, floor } = computeRestMetrics(m, sizes);
  assert.deepEqual(spreadOffsetForBone(m, "root", restW, restBounds, 1), [0, 0]);
  assert.deepEqual(spreadOffsetForBone(m, "head", restW, restBounds, 0), [0, 0]);
  const [sx, sy] = spreadOffsetForBone(m, "head", restW, restBounds, 1);
  assert.ok(Math.hypot(sx, sy) > 10);

  // physicsPose with huge t must be capped and fast
  const t0 = performance.now();
  const p = physicsPose(m, "dead", 10000, restW, floor, sizes);
  assert.ok(performance.now() - t0 < 500);
  assert.ok(p.world.head.every(Number.isFinite));
});

test("isDescendant prevents reparent cycles", () => {
  const m = createStarterProject();
  assert.equal(isDescendant(m, "torso", "blade"), true);
  assert.equal(isDescendant(m, "blade", "torso"), false);
});

test("findAlphaIslands handles transparent, opaque, multi-row, and short buffers", () => {
  assert.deepEqual(findAlphaIslands(new Uint8Array(10 * 10 * 4), 10, 10), []);
  assert.deepEqual(findAlphaIslands(new Uint8Array(4), 10, 10), []);

  const opaque = new Uint8Array(20 * 20 * 4).fill(255);
  const full = findAlphaIslands(opaque, 20, 20, { alphaThreshold: 20, minArea: 10, pad: 0 });
  assert.equal(full.length, 1);
  assert.equal(full[0].w, 20);

  const w = 40, h = 40;
  const rgba = new Uint8Array(w * h * 4);
  const paint = (x0, y0, x1, y1) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        rgba[(y * w + x) * 4 + 3] = 255;
      }
    }
  };
  paint(2, 2, 12, 12);   // row 0, left
  paint(24, 4, 36, 16);  // row 0, right
  paint(5, 24, 15, 34);  // row 1
  paint(18, 18, 19, 19); // 1 px noise

  const islands = findAlphaIslands(rgba, w, h, { alphaThreshold: 20, minArea: 25, pad: 1 });
  assert.equal(islands.length, 3);
  assert.equal(islands[0].x, 1);
  assert.equal(islands[1].x, 23);
  assert.equal(islands[2].y, 23);
});

test("storage importFromFiles & buildRigPack handle custom modelName, rigpack assets, and errors", async () => {
  const m = createStarterProject();
  const pack = buildRigPack(m, { head: "data:image/png;base64,AA==" });
  assert.equal(pack.assets.head, "data:image/png;base64,AA==");

  const mockJsonFile = (name, obj) => ({
    name,
    type: "application/json",
    async text() { return typeof obj === "string" ? obj : JSON.stringify(obj); },
  });

  const imported = await importFromFiles([mockJsonFile("boss.rigpack.json", pack)], { modelName: "custom-boss" });
  assert.equal(imported.mode, "project");
  assert.equal(imported.model.meta.name, "custom-boss");
  assert.equal(imported.model.assets, undefined);
  assert.equal(imported.assets.head, "data:image/png;base64,AA==");

  await assert.rejects(() => importFromFiles([mockJsonFile("bad.json", "{not-json")]), /Invalid JSON/);
  await assert.rejects(() => importFromFiles([{ name: "readme.txt", type: "text/plain" }]));
});

test("bundled masmorra-ia samples normalize and have all PNG assets present", () => {
  const catalog = JSON.parse(fs.readFileSync(path.resolve("samples/index.json"), "utf8"));
  assert.ok(catalog.length >= 2);
  for (const item of catalog) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(item.rigUrl), "utf8"));
    const m = normalizeProject(raw, item.id);
    for (const [bName, bone] of Object.entries(m.bones)) {
      if (bone.img) {
        const pngPath = path.resolve(item.partsBase, `${bone.img}.png`);
        assert.ok(fs.existsSync(pngPath), `Missing ${pngPath} for bone ${bName}`);
      }
    }
    for (const [animName, A] of Object.entries(m.anims)) {
      if (A.physics) continue;
      const p = samplePose(m, animName, A.dur * 0.5);
      const W = worldMatrices(m, p.bones);
      for (const bName of Object.keys(m.bones)) {
        assert.ok(W[bName].every(Number.isFinite), `Non-finite matrix in ${item.id}/${animName}/${bName}`);
      }
    }
  }
});

test("horizontal bone mirror round-trip preserves exact world matrix", () => {
  const m = createStarterProject();
  const b = m.bones.forearmR;
  const W0 = worldMatrices(m, {});
  const cx = 60;
  const mirrorOnce = (W, bone) => {
    const { wx, wy, wr, ws } = boneWorldTRS(W, bone);
    return mul(mul(mul(T(2 * cx - wx, wy), R(-wr)), S(ws)), T(-bone.pivot[0], -bone.pivot[1]));
  };
  const Wmir = mirrorOnce(W0.forearmR, b);
  const Wback = mirrorOnce(Wmir, b);
  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(W0.forearmR[i] - Wback[i]) < 1e-4);
  }
});

test("local AI assist JSON extraction & strict clip/hierarchy patch validation", () => {
  const m = createStarterProject();
  const parsed = extractJsonFromReply('Here you go:\n```json\n{"name":"jump","dur":0.8,"loop":true,"keys":[{"u":0,"p":{"torso":{"r":12},"ghostBone":{"r":99}}},{"u":0.5,"ease":"outCubic","p":{"head":{"r":-15,"z":9,"s":1.2}}},{"u":1,"p":{}}]}\n```');
  const validated = validateClipPatch(parsed, m);
  assert.equal(validated.name, "jump");
  assert.equal(validated.clip.keys[0].p.ghostBone, undefined);
  assert.equal(validated.clip.keys[1].p.head.z, 9);
  assert.deepEqual(validated.clip.keys[2].p, validated.clip.keys[0].p); // loop sync enforced

  // Hierarchy patch must reject parent cycles (e.g., torso -> blade)
  const hPatch = validateHierarchyPatch(
    { bones: { torso: { parent: "blade", z: 12 }, head: { parent: "torso", z: 20, flip: true } } },
    m
  );
  const torsoUpd = hPatch.find(u => u.bone === "torso");
  assert.equal(torsoUpd.parent, undefined); // cycle rejected
  assert.equal(torsoUpd.z, 12);
  const headUpd = hPatch.find(u => u.bone === "head");
  assert.equal(headUpd.z, 20);
  assert.equal(headUpd.flip, true);
});

test("rig-seed.json pre-wired rig normalizes creature name, frame export, groups & ignores previews", async () => {
  const seed = {
    creature: "skeleton-knight",
    frame: { size: 1024, groundY: 975, figureH: 560 },
    bones: {
      root: { parent: null, img: null, pivot: [0, 0], pos: [514, 679], rest: { r: 0, s: 0.3 }, z: 0 },
      torso: { parent: "root", img: "torso", pivot: [100, 100], pos: [0, 0], rest: { r: 0, s: 1 }, z: 5 },
      upperArmL: { parent: "torso", img: "upperArmB", pivot: [20, 20], pos: [60, 20], rest: { r: -8, s: 1 }, z: 2, flip: true },
      upperArmR: { parent: "torso", img: "upperArmA", pivot: [20, 20], pos: [10, 20], rest: { r: 4, s: 1 }, z: 6 },
    },
  };
  const fakeJson = (name, obj, rel = name) => ({
    name,
    webkitRelativePath: rel,
    type: "application/json",
    text: async () => JSON.stringify(obj),
  });
  const res = await importFromFiles([
    fakeJson("cut.json", { torso: [0, 0, 10, 10] }, "skeleton-knight/cut.json"),
    fakeJson("rig-seed.json", seed, "skeleton-knight/rig-seed.json"),
    { name: "assembled.png", webkitRelativePath: "skeleton-knight/previews/assembled.png", type: "image/png" },
  ]);
  assert.equal(res.mode, "project");
  assert.equal(res.name, "skeleton-knight");
  assert.equal(res.model.meta.export.groundY, 975);
  assert.equal(res.model.bones.upperArmL.flip, true);
  assert.deepEqual(res.model.meta.swapPairs, [["upperArmL", "upperArmR"]]);
  assert.ok(res.model.anims.idle);
  assert.equal(res.assets.assembled, undefined);
});

test("Wave 3: 2-Bone IK solver lands end-effector on target (<0.5px error) & detects chains", () => {
  const m = createStarterProject();
  const sizes = { pelvis: [120, 84], torso: [140, 164], head: [108, 114], upperArm: [48, 124], forearm: [42, 122], femur: [52, 136], shin: [48, 142], blade: [44, 174] };
  const W0 = worldMatrices(m, {});

  // 3-link end-effector chain (upperArmR -> forearmR -> blade)
  const armChain = getChainForBone(m, "blade", W0, sizes);
  assert.equal(armChain.upper, "upperArmR");
  assert.equal(armChain.mid, "forearmR");
  assert.equal(armChain.tip, "blade");

  // 2-link leg chain (femurR -> shinR)
  const legChain = getChainForBone(m, "shinR", W0, sizes);
  assert.equal(legChain.upper, "femurR");
  assert.equal(legChain.mid, "shinR");

  // Body anchors have no IK chain
  assert.equal(getChainForBone(m, "torso", W0, sizes), null);
  assert.equal(getChainForBone(m, "root", W0, sizes), null);

  // Solve IK for both bend directions and verify world end-effector reaches target
  const upperPos = apply(W0[armChain.upper], m.bones[armChain.upper].pivot[0], m.bones[armChain.upper].pivot[1]);
  const midPos = apply(W0[armChain.mid], m.bones[armChain.mid].pivot[0], m.bones[armChain.mid].pivot[1]);
  const endPos = apply(W0[armChain.tip], armChain.endLocal[0], armChain.endLocal[1]);
  const target = [upperPos[0] - 85, upperPos[1] + 95];

  for (const flipBend of [false, true]) {
    const { dUpperDeg, dMidDeg } = solveTwoBoneIK(upperPos, midPos, endPos, target, { flipBend });
    assert.ok(Number.isFinite(dUpperDeg) && Number.isFinite(dMidDeg));
    const poseBones = {
      [armChain.upper]: { r: dUpperDeg },
      [armChain.mid]: { r: dMidDeg },
    };
    const W1 = worldMatrices(m, poseBones);
    const actualEnd = apply(W1[armChain.tip], armChain.endLocal[0], armChain.endLocal[1]);
    const err = Math.hypot(actualEnd[0] - target[0], actualEnd[1] - target[1]);
    assert.ok(err < 0.5, `IK error too large (${err}px) for flipBend=${flipBend}`);
  }
});

test("Wave 3: Floor Pin deltaY aligns lowest foot to floor & quantizeTime steps FPS cleanly", () => {
  const m = createStarterProject();
  const sizes = { pelvis: [120, 84], torso: [140, 164], head: [108, 114], upperArm: [48, 124], forearm: [42, 122], femur: [52, 136], shin: [48, 142], blade: [44, 174] };
  const { floor } = computeRestMetrics(m, sizes);
  const lifted = { root: { y: -45 } };
  const dy = computeFloorPinDeltaY(m, lifted, floor, sizes);
  assert.ok(Math.abs(dy - 43) < 3, `Expected floor pin dy near +43..45, got ${dy}`);

  assert.equal(quantizeTime(0.37, 0, 1, false), 0.37);
  assert.ok(Math.abs(quantizeTime(0.37, 10, 1, false) - 0.3) < 1e-6);
  assert.ok(Math.abs(quantizeTime(1.26, 10, 1, true) - 0.2) < 1e-6);
});

test("Wave 4: Spritesheet layout, Runtime JSON, DragonBones 5.5 subset & PWA manifest", () => {
  const m = createStarterProject();
  const sizes = { pelvis: [120, 84], torso: [140, 164], head: [108, 114], upperArm: [48, 124], forearm: [42, 122], femur: [52, 136], shin: [48, 142], blade: [44, 174] };

  const strip = computeSheetLayout(8, 256, "strip");
  assert.equal(strip.width, 2048);
  assert.equal(strip.height, 256);
  assert.equal(strip.rects.length, 8);

  const grid = computeSheetLayout(6, 256, "grid");
  assert.equal(grid.cols, 3);
  assert.equal(grid.rows, 2);
  assert.equal(grid.rects[5].x, 512);
  assert.equal(grid.rects[5].y, 256);

  const rt = buildRuntimeJson(m);
  assert.equal(rt.format, "cutout-runtime-v1");
  assert.ok(rt.bones.torso && rt.anims.idle && rt.anims.dead.physics);

  const db = buildDragonBonesJson(m, sizes, 24);
  assert.equal(db.version, "5.5");
  assert.equal(db.armature.length, 1);
  assert.equal(db.armature[0].bone[0].name, "root");
  assert.ok(db.armature[0].slot.length >= 10);
  assert.ok(db.armature[0].animation.some(a => a.name === "strike"));

  const manifest = JSON.parse(fs.readFileSync(path.resolve("manifest.json"), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.ok(fs.existsSync(path.resolve(manifest.icons[0].src)));
  assert.ok(fs.existsSync(path.resolve("samples/skeleton-boss/source/boss-parts-sheet.webp")));
});

test("Wave 3 & 4 edge cases: detached IK/FloorPin, DragonBones detached conversion, runtime strip, oversized spritesheet", () => {
  const m = createStarterProject();
  const sizes = { pelvis: [120, 84], torso: [140, 164], head: [108, 114], upperArm: [48, 124], forearm: [42, 122], femur: [52, 136], shin: [48, 142], blade: [44, 174] };
  const W0 = worldMatrices(m, {});

  // Detached bone / parent / grandparent -> getChainForBone returns null
  assert.equal(getChainForBone(m, "blade", W0, sizes, { blade: { sep: 1 } }), null);
  assert.equal(getChainForBone(m, "blade", W0, sizes, { forearmR: { sep: 1 } }), null);
  assert.equal(getChainForBone(m, "blade", W0, sizes, { upperArmR: { sep: 1 } }), null);

  // Degenerate / unreachable / NaN IK targets stay finite
  for (const args of [
    [[0, 0], [0, 50], [0, 100], [500, 500]],   // unreachable
    [[0, 0], [0, 50], [0, 100], [0, 0]],       // zero distance (target === upper)
    [[0, 0], [0, 0], [0, 50], [20, 20]],       // zero-length upper bone
    [[0, 0], [0, 50], [0, 100], [NaN, 10]],    // NaN target
  ]) {
    const res = solveTwoBoneIK(...args);
    assert.ok(Number.isFinite(res.dUpperDeg) && Number.isFinite(res.dMidDeg));
  }

  // Floor Pin ignores detached floor bones (no runaway shift)
  const { floor } = computeRestMetrics(m, sizes);
  const detachedFeet = { shinL: { sep: 1, y: -500 }, shinR: { sep: 1, y: -500 } };
  const dyDetached = computeFloorPinDeltaY(m, detachedFeet, floor, sizes);
  // Falls back to remaining attached image bones (not the -500 detached feet)
  assert.ok(Math.abs(dyDetached) < 400);

  // DragonBones converts detached (sep:1) keyframe to parent-local, skips physics clips, emits flip scX: -1
  m.bones.upperArmL.flip = true;
  const k1 = m.anims.strike.keys[1];
  const Wk1 = worldMatrices(m, keyPose(m, k1).bones);
  const locWorld = localChannelsFromWorld(ID, Wk1.forearmR, m.bones.forearmR);
  k1.p.forearmR = { ...locWorld, x: locWorld.x + 30, sep: 1 };
  const db = buildDragonBonesJson(m, sizes, 24);
  const arm = db.armature[0];
  assert.equal(arm.animation.some(a => a.name === "dead"), false);
  const flipSlot = arm.skin[0].slot.find(s => s.name === "upperArmL");
  assert.equal(flipSlot.display[0].transform.scX, -1);
  const strikeAnim = arm.animation.find(a => a.name === "strike");
  const faTl = strikeAnim.bone.find(b => b.name === "forearmR");
  assert.ok(Number.isFinite(faTl.translateFrame[1].x) && Number.isFinite(faTl.rotateFrame[1].rotate));
  assert.ok(Math.abs(faTl.translateFrame[1].x) < 200); // parent-local, not raw world offset

  // buildRuntimeJson strips default channels while preserving sep/hide/z
  m.anims.idle.keys[1].p.head = { r: 0, x: 0, y: 0, s: 1, hide: 1, z: 12 };
  const rt = buildRuntimeJson(m);
  assert.deepEqual(rt.anims.idle.keys[1].p.head, { hide: 1, z: 12 });

  // renderSpritesheet throws on unknown anim and oversized dimensions
  assert.throws(
    () => renderSpritesheet({ model: m, animName: "nonexistent", drawFrameToCanvas: () => {} }),
    /Unknown animation/
  );
  assert.throws(
    () => renderSpritesheet({ model: m, animName: "idle", frameCount: 64, frameSize: 1024, layout: "strip", drawFrameToCanvas: () => {} }),
    /exceeds browser canvas limits/
  );
});

test("Catmull-Rom roundness (smooth) and hierarchical follow-through (overlap) produce smooth C1 motion", () => {
  const m = createStarterProject();
  // Exact pass-through at keyframes and continuous loop seam when smooth=1
  m.anims.walk.smooth = 1;
  const atK0 = samplePose(m, "walk", 0);
  const atK1 = samplePose(m, "walk", 0.25);
  assert.ok(Math.abs(atK0.bones.femurR.r - 26) < 1e-4);
  assert.ok(Math.abs(atK1.bones.femurR.r - 4) < 1e-4);

  // Mid-segment value with smooth=1 differs from linear (rounded arc) and stays finite
  const linearWalk = structuredClone(m);
  linearWalk.anims.walk.smooth = 0;
  linearWalk.anims.walk.keys.forEach(k => { k.ease = "linear"; });
  const mLin = samplePose(linearWalk, "walk", 0.125).bones.femurR.r;
  const mSmooth = samplePose(m, "walk", 0.125).bones.femurR.r;
  assert.ok(Number.isFinite(mSmooth));
  assert.ok(Math.abs(mSmooth - mLin) > 0.5);

  // Seamless loop wraparound: t=0.001 and t=0.999 must be nearly identical
  const nearEnd = samplePose(m, "walk", 0.999).bones.femurR.r;
  const nearStart = samplePose(m, "walk", 0.001).bones.femurR.r;
  assert.ok(Math.abs(nearEnd - nearStart) < 1.5);

  // Hierarchical follow-through (overlap=1): child bone (blade) lags behind parent at same t
  m.anims.strike.overlap = 1;
  const pOverlap = samplePose(m, "strike", 0.35);
  const mNoOv = structuredClone(m);
  mNoOv.anims.strike.overlap = 0;
  const pNoOv = samplePose(mNoOv, "strike", 0.35);
  assert.ok(Number.isFinite(pOverlap.bones.blade.r));
  assert.notEqual(pOverlap.bones.blade.r, pNoOv.bones.blade.r);
});

test("Weapon tools: 2-click calibrateBoneFromGripTip, noInheritRot, and boneFxFilter", () => {
  const m = createStarterProject();
  const W0 = worldMatrices(m, {});
  const blade = m.bones.blade;
  const Wp = W0.forearmR;

  // Calibrate a diagonal weapon PNG (grip=[10, 10], tip=[110, 110] -> +45 deg, len=141.42) to target -90 deg, len=160
  const cal = calibrateBoneFromGripTip(blade, Wp, [10, 10], [110, 110], { worldAng: -90, worldLen: 160 });
  assert.ok(cal);
  blade.pivot = cal.pivot;
  blade.rest.r = cal.restR;
  blade.rest.s = cal.restS;

  const W1 = worldMatrices(m, {});
  const M = W1.blade;
  const gW = [M[0] * 10 + M[2] * 10 + M[4], M[1] * 10 + M[3] * 10 + M[5]];
  const tW = [M[0] * 110 + M[2] * 110 + M[4], M[1] * 110 + M[3] * 110 + M[5]];
  const actualLen = Math.hypot(tW[0] - gW[0], tW[1] - gW[1]);
  const actualAng = (Math.atan2(tW[1] - gW[1], tW[0] - gW[0]) * 180) / Math.PI;
  assert.ok(Math.abs(actualLen - 160) < 0.6, `expected len ~160, got ${actualLen}`);
  assert.ok(Math.abs(actualAng - -90) < 0.2, `expected ang ~-90, got ${actualAng}`);

  // noInheritRot keeps child world angle fixed when parent rotates +60 deg
  blade.noInheritRot = true;
  blade.rest.r = 15;
  const Wrot = worldMatrices(m, { forearmR: { r: 60 }, upperArmR: { r: 40 } });
  const trs = boneWorldTRS(Wrot.blade, blade);
  assert.ok(Math.abs(trs.wr - 15) < 1e-3);

  // boneFxFilter
  assert.equal(boneFxFilter(null), "none");
  assert.equal(boneFxFilter({ bri: 100, con: 100, sat: 100, hue: 0 }), "none");
  assert.equal(
    boneFxFilter({ bri: 88, con: 115, sat: 90, hue: -12 }),
    "brightness(88%) contrast(115%) saturate(90%) hue-rotate(-12deg)"
  );
});

test("importFromFiles strips UTF-8 BOM from rig-seed.json and reports missing PNGs", async () => {
  const seed = {
    creature: "bom-goblin",
    bones: {
      root: { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 },
      torso: { parent: "root", img: "body", pivot: [32, 32], pos: [0, 0], rest: { r: 0, s: 1 }, z: 2 },
      head: { parent: "torso", img: "skull", pivot: [16, 16], pos: [32, 0], rest: { r: 0, s: 1 }, z: 3 },
    },
  };
  const bomFile = {
    name: "rig-seed.json",
    type: "application/json",
    text: async () => "\uFEFF" + JSON.stringify(seed),
  };
  const res = await importFromFiles([bomFile]);
  assert.equal(res.mode, "project");
  assert.equal(res.model.meta.name, "bom-goblin");
  assert.match(res.note, /missing \d+ PNG/i);
  assert.match(res.note, /body/);
  assert.match(res.note, /skull/);
});

test("packCreatureFolder packs BOM-prefixed rig-seed.json + parts/*.png into valid .rigpack.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cutout-pack-"));
  try {
    const partsDir = path.join(tmp, "parts");
    fs.mkdirSync(partsDir, { recursive: true });
    const seed = {
      creature: "cave/orc:boss",
      bones: {
        root: { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 },
        torso: { parent: "root", img: "body", pivot: [10, 10], pos: [0, 0], rest: { r: 0, s: 1 }, z: 2 },
        club: { parent: "torso", img: "missingClub", pivot: [5, 5], pos: [10, 0], rest: { r: 0, s: 1 }, z: 3 },
      },
    };
    fs.writeFileSync(path.join(tmp, "rig-seed.json"), "\uFEFF" + JSON.stringify(seed), "utf8");
    // Minimal 1x1 transparent PNG bytes
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    );
    fs.writeFileSync(path.join(partsDir, "body.png"), tinyPng);

    const res = packCreatureFolder(tmp);
    assert.ok(fs.existsSync(res.dest));
    assert.equal(path.basename(res.dest), "cave_orc_boss.rigpack.json");
    assert.equal(res.parts, 1);
    assert.deepEqual(res.missing, ["missingClub"]);

    const packed = JSON.parse(fs.readFileSync(res.dest, "utf8"));
    assert.equal(packed.version, 3);
    assert.ok(packed.assets.body.startsWith("data:image/png;base64,"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
