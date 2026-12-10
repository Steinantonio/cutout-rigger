import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { ID, localChannelsFromWorld } from "../src/core/math.js";
import { normalizeProject, createModelFromParts, createStarterProject } from "../src/core/schema.js";
import { worldMatrices, keyPose, samplePose, physicsPose, computeRestMetrics, isDescendant } from "../src/core/pose.js";
import { findAlphaIslands } from "../src/io/slicer.js";

test("normalizeProject imports legacy rig-v2 format", () => {
  const legacy = {
    rig: {
      bones: {
        root: { parent: null, img: null, pivot: [0, 0], pos: [0, 0], rest: { r: 0, s: 1 }, z: 0 },
        torso: { parent: "root", img: "ribcage", pivot: [100, 100], pos: [0, 0], rest: { r: 0, s: 1 }, z: 5 },
        upperArmL: { parent: "torso", img: "armL", pivot: [20, 20], pos: [80, 30], rest: { r: -10, s: 1 }, z: 3 },
        upperArmR: { parent: "torso", img: "armR", pivot: [20, 20], pos: [20, 30], rest: { r: 10, s: 1 }, z: 6 },
      },
    },
    anims: {
      idle: { dur: 1.5, loop: true, keys: [{ u: 0, p: {} }, { u: 1, p: {} }] },
    },
  };
  const m = normalizeProject(legacy, "boss");
  assert.equal(m.version, 3);
  assert.equal(m.meta.name, "boss");
  assert.ok(m.groups.length >= 2);
  assert.deepEqual(m.meta.swapPairs, [["upperArmL", "upperArmR"]]);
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

test("cross-key attached <-> detached interpolation produces finite world matrices", () => {
  const m = createStarterProject();
  const k1 = m.anims.strike.keys[1];
  const W1 = worldMatrices(m, keyPose(m, k1).bones);
  const loc = localChannelsFromWorld(ID, W1.forearmR, m.bones.forearmR);
  k1.p.forearmR = { ...loc, x: loc.x + 120, y: loc.y - 40, sep: 1 };

  const mid = samplePose(m, "strike", 0.15);
  assert.equal(mid.bones.forearmR.sep, 1);
  const Wmid = worldMatrices(m, mid.bones);
  assert.ok(Wmid.forearmR.every(Number.isFinite));
  assert.ok(Wmid.blade.every(Number.isFinite));
});

test("generic physicsPose works on arbitrary uploaded parts", () => {
  const m = createModelFromParts("goblin", [
    { name: "head", w: 64, h: 64 },
    { name: "body", w: 80, h: 100 },
    { name: "club", w: 40, h: 120 },
  ]);
  const sizes = { head: [64, 64], body: [80, 100], club: [40, 120] };
  const { restW, floor } = computeRestMetrics(m, sizes);
  const p = physicsPose(m, "scatter", 1.2, restW, floor, sizes);
  assert.ok(p.world.head.every(Number.isFinite));
  assert.ok(p.world.body.every(Number.isFinite));
  assert.ok(p.world.club.every(Number.isFinite));
});

test("isDescendant prevents reparent cycles", () => {
  const m = createStarterProject();
  assert.equal(isDescendant(m, "torso", "blade"), true);
  assert.equal(isDescendant(m, "blade", "torso"), false);
});

test("findAlphaIslands detects separate transparent islands cleanly", () => {
  const w = 40, h = 20;
  const rgba = new Uint8Array(w * h * 4);
  const paint = (x0, y0, x1, y1) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        rgba[(y * w + x) * 4 + 3] = 255;
      }
    }
  };
  paint(2, 2, 12, 12);   // 100 px
  paint(24, 4, 36, 16);  // 144 px
  paint(18, 18, 19, 19); // 1 px noise (should be ignored)

  const islands = findAlphaIslands(rgba, w, h, { alphaThreshold: 20, minArea: 25, pad: 1 });
  assert.equal(islands.length, 2);
  assert.equal(islands[0].x, 1);
  assert.equal(islands[0].y, 1);
  assert.equal(islands[1].x, 23);
  assert.equal(islands[1].y, 3);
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
