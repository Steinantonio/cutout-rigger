// Local-only AI Assist client (Ollama / LM Studio / BYOK OpenAI-compatible endpoints)
// Zero backend, zero dependencies; validates all returned patches strictly against the rig schema.

import { EASE_NAMES } from "../core/math.js";
import { CH } from "../core/schema.js";
import { isDescendant } from "../core/pose.js";

export const AI_PRESETS = {
  ollama: {
    label: "Ollama (local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:7b",
    needsKey: false,
  },
  lmstudio: {
    label: "LM Studio (local)",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "local-model",
    needsKey: false,
  },
  byok: {
    label: "BYOK OpenAI-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    needsKey: true,
  },
};

export function extractJsonFromReply(text) {
  if (!text || typeof text !== "string") throw new Error("Empty model response");
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("Could not find valid JSON object in AI response");
  }
}

export function buildRigSummary(model, imgSizes = {}) {
  const bones = {};
  for (const [name, b] of Object.entries(model.bones || {})) {
    const sz = b.img && imgSizes[b.img] ? imgSizes[b.img] : null;
    bones[name] = {
      parent: b.parent,
      restR: b.rest?.r || 0,
      restS: b.rest?.s || 1,
      z: b.z ?? 0,
      ...(sz ? { size: sz } : {}),
    };
  }
  return { name: model.meta?.name || "model", bones };
}

export function validateClipPatch(raw, model, fallbackName = "ai_clip") {
  if (!raw || typeof raw !== "object") throw new Error("Clip patch must be a JSON object");
  const src = raw.clip && typeof raw.clip === "object" ? raw.clip : raw;
  const nameRaw = String(raw.name || src.name || fallbackName)
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  const name = nameRaw || fallbackName;
  const dur = Number(src.dur);
  if (!Number.isFinite(dur) || dur < 0.08 || dur > 20) {
    throw new Error("Clip duration must be between 0.08 and 20 seconds");
  }
  if (!Array.isArray(src.keys) || src.keys.length < 2) {
    throw new Error("Clip must include at least 2 keyframes");
  }
  const validBones = new Set(Object.keys(model.bones || {}));
  const validEases = new Set(EASE_NAMES);
  const keys = [];

  for (const k of src.keys) {
    if (!k || typeof k !== "object") continue;
    const u = Number(k.u);
    if (!Number.isFinite(u)) continue;
    const p = {};
    if (k.p && typeof k.p === "object") {
      for (const [bName, chObj] of Object.entries(k.p)) {
        if (!validBones.has(bName) || !chObj || typeof chObj !== "object") continue;
        const clean = {};
        for (const c of CH) {
          if (chObj[c] === undefined) continue;
          const v = Number(chObj[c]);
          if (!Number.isFinite(v)) continue;
          const def = c === "s" ? 1 : 0;
          if (c === "s" && (v < 0.1 || v > 6)) continue;
          if (Math.abs(v - def) > 1e-4) clean[c] = +v.toFixed(c === "s" ? 3 : 2);
        }
        if (chObj.z !== undefined && Number.isFinite(Number(chObj.z))) {
          clean.z = +Number(chObj.z).toFixed(2);
        }
        if (chObj.sep) clean.sep = 1;
        if (chObj.hide) clean.hide = 1;
        if (Object.keys(clean).length) p[bName] = clean;
      }
    }
    const entry = {
      u: Math.min(1, Math.max(0, +u.toFixed(3))),
      p,
    };
    if (k.ease && validEases.has(k.ease)) entry.ease = k.ease;
    if (Number.isFinite(Number(k.tint)) && Number(k.tint) > 0) {
      entry.tint = Math.min(1, Math.max(0, +Number(k.tint).toFixed(2)));
    }
    keys.push(entry);
  }

  if (keys.length < 2) throw new Error("Validated clip has fewer than 2 keyframes");
  keys.sort((a, b) => a.u - b.u);
  keys[0].u = 0;
  keys[keys.length - 1].u = 1;
  const loop = Boolean(src.loop);
  if (loop) {
    keys[keys.length - 1].p = JSON.parse(JSON.stringify(keys[0].p));
  }
  return { name, clip: { dur: +dur.toFixed(2), loop, keys } };
}

export function validateHierarchyPatch(raw, model) {
  if (!raw || typeof raw !== "object") throw new Error("Hierarchy patch must be a JSON object");
  const updates = raw.bones && typeof raw.bones === "object" ? raw.bones : raw;
  const temp = {
    bones: Object.fromEntries(
      Object.entries(model.bones).map(([k, v]) => [k, { ...v }])
    ),
  };
  const applied = [];

  for (const [bName, spec] of Object.entries(updates)) {
    if (bName === "root" || !temp.bones[bName] || !spec || typeof spec !== "object") continue;
    const change = {};
    if (typeof spec.parent === "string" && temp.bones[spec.parent] && spec.parent !== bName) {
      if (!isDescendant(temp, bName, spec.parent)) {
        temp.bones[bName].parent = spec.parent;
        change.parent = spec.parent;
      }
    }
    if (spec.z !== undefined && Number.isFinite(Number(spec.z))) {
      change.z = +Number(spec.z).toFixed(2);
    }
    if (typeof spec.flip === "boolean") {
      change.flip = spec.flip;
    }
    if (Object.keys(change).length) applied.push({ bone: bName, ...change });
  }
  if (!applied.length) throw new Error("No valid bone hierarchy updates found in AI response");
  return applied;
}

export async function runLocalAiAssist({
  baseUrl,
  modelName,
  apiKey = "",
  task = "generate_clip",
  prompt = "",
  model,
  imgSizes = {},
  curAnim = "idle",
}) {
  const url = String(baseUrl || "").trim().replace(/\/+$/, "") + "/chat/completions";
  if (!/^https?:\/\//i.test(url)) throw new Error("Base URL must start with http:// or https://");
  if (!modelName || !modelName.trim()) throw new Error("Model name is required");

  const summary = buildRigSummary(model, imgSizes);
  let systemPrompt =
    "You are a 2D cut-out skeletal animation assistant. Reply ONLY with raw valid JSON (no prose). " +
    "Angles r are degrees (+ = clockwise), offsets x/y are parent pixels, scale s defaults to 1. " +
    "Valid eases: " + EASE_NAMES.join(", ") + ".";

  let userPrompt = "";
  if (task === "generate_clip") {
    userPrompt =
      `Rig summary:\n${JSON.stringify(summary)}\n\n` +
      `Task: Create a new animation clip for: "${prompt || "energetic attack swing"}".\n` +
      `Return JSON: {"name":"clip_name","dur":0.85,"loop":false,"keys":[{"u":0,"p":{}},{"u":0.35,"ease":"outCubic","p":{"bone":{"r":45}}},{"u":1,"ease":"inOutCubic","p":{}}]}`;
  } else if (task === "polish_clip") {
    const clip = model.anims?.[curAnim];
    if (!clip || clip.physics) throw new Error("Current clip is not keyframed");
    userPrompt =
      `Rig summary:\n${JSON.stringify(summary)}\n\n` +
      `Current clip "${curAnim}":\n${JSON.stringify(clip)}\n\n` +
      `Task: Polish/improve this clip according to: "${prompt || "add anticipation and follow-through"}".\n` +
      `Return JSON with the exact schema: {"name":"${curAnim}","dur":${clip.dur},"loop":${!!clip.loop},"keys":[...]}`;
  } else if (task === "suggest_hierarchy") {
    userPrompt =
      `Rig summary:\n${JSON.stringify(summary)}\n\n` +
      `Task: Suggest clean parent links and draw order z for these bones (${prompt || "standard humanoid/creature hierarchy under root"}).\n` +
      `Return JSON: {"bones":{"boneName":{"parent":"parentBone","z":5}}}`;
  } else {
    throw new Error(`Unknown AI task: ${task}`);
  }

  const headers = { "Content-Type": "application/json" };
  if (apiKey && apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

  const body = {
    model: modelName.trim(),
    temperature: 0.35,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  };

  const resp = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`AI endpoint HTTP ${resp.status}${errText ? ": " + errText.slice(0, 140) : ""}`);
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  const parsed = extractJsonFromReply(content);

  if (task === "suggest_hierarchy") {
    return { kind: "hierarchy", updates: validateHierarchyPatch(parsed, model) };
  }
  return {
    kind: "clip",
    ...validateClipPatch(parsed, model, task === "polish_clip" ? curAnim : "ai_clip"),
    replace: task === "polish_clip",
  };
}
