import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { ID, T, R, S, mul, invLin, nearEquiv, boneWorldTRS, localChannelsFromWorld, EASE } from "../src/core/math.js";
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
} from "../src/core/pose.js";
import { findAlphaIslands } from "../src/io/slicer.js";
import { buildRigPack, importFromFiles } from "../src/io/storage.js";
import { extractJsonFromReply, validateClipPatch, validateHierarchyPatch } from "../src/io/ai-assist.js";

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
