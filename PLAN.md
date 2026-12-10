# PLAN — Cutout Rigger

## Objetivo
Criar um app standalone leve e sem dependências para rigging e animação 2D cut-out voltado a desenvolvimento de jogos, derivado do `rig-poc-v2` do `masmorra-ia`, com suporte a upload de modelos, separação de membros, autoria visual de ossos/clipes e exportação para pipeline de jogo.

## Decisões arquiteturais
- **Zero build / zero dependências**: HTML + CSS + ES Modules nativos (sem Electron, React ou bundler).
- **Render sob demanda (dirty flag)**: 0% CPU quando pausado/ocioso; HiDPI limitado a 2×.
- **Formato de projeto agnóstico (`version: 3`)**: nenhum dado hardcoded de personagem no código; adaptador automático aceita `rig-v2.json` (`{ rig, anims }`).
- **Armazenamento local em 3 camadas**:
  1. **IndexedDB** como biblioteca persistente de modelos (inclui blobs/dataURLs de PNGs sem limite de 5 MB).
  2. **File System Access API** (`showDirectoryPicker`) opcional para abrir e salvar direto na pasta do personagem (`parts/*.png` + `rig.json`).
  3. **Pacote portátil `.rigpack.json`** (JSON único com imagens embutidas em base64) + upload de múltiplos PNGs e Parts Sheets recortadas no browser.

## Estado das Waves

- [x] **Setup & Docs** — Repositório `C:\Trabalho\cutout-rigger` (https://github.com/Steinantonio/cutout-rigger), `README.md`, `PLAN.md`, `docs/MODEL_FORMAT.md`.
- [x] **Wave 1 — Desacoplamento e Núcleo Modular** (`src/core/*`, `src/ui/stage.js`, `src/ui/timeline.js`, schema v3 + importador `rig-v2`, dummy procedural inicial).
- [x] **Wave 2 — Upload de Modelos, Biblioteca IndexedDB, Samples e Autoria de Rig** (`src/io/storage.js`, `src/io/slicer.js`, modal de upload multi-PNG / parts sheet auto-slicer / pasta / `.rigpack.json`, samples `skeleton-boss` e `skeleton-v1` integrados, árvore de ossos + reparenting sem salto, CRUD de clipes).
- [x] **Wave 3 — Ergonomia de Animação** (2-Bone IK `J` + flip bend, Floor Pin `G` com filtro de ossos soltos, guia de escala in-game, FPS discreto 8/12/24, cópia de pose entre clipes `pull pose`, dope sheet compacto).
- [x] **Wave 4 — Exportação para Pipeline + PWA + Preview/Portfolio** (spritesheet strip/grid + JSON com guarda de limite de canvas, `cutout-runtime-v1` JSON, DragonBones 5.5 subset com conversão de membros soltos, `manifest.json` + `icons/icon.svg`, OpenGraph meta tags, botão `Try Sample Sheet`).
- [ ] **Wave 5 — Floating AI Animation Chat + Sidebar Declutter** (cloud-first AI API + model discovery + vision snapshot + floating chat drawer + 3-tab sidebar reorganization).

## Next-Session Handoff: Wave 5 — Floating AI Animation Chat + Sidebar Declutter

Context: User has limited local GPU VRAM and prefers cloud/API endpoints first (with local Ollama/LM Studio as optional fallback). Also keep `AGENTS.md` mandatory `code-reviewer` gate active on every delivery.

1. **API Key + Auto-Discovered Models + Custom Model Input (`src/io/ai-assist.js`)**
   - Add cloud-first presets alongside local ones:
     - **Gemini Free (vision-capable):** `https://generativelanguage.googleapis.com/v1beta/openai` (`gemini-2.5-flash`)
     - **DeepSeek:** `https://api.deepseek.com/v1` (`deepseek-chat`)
     - **OpenCode Go / Custom OpenAI-compatible:** editable endpoint + custom model
     - **Ollama / LM Studio (local):** optional fallback (if local vision is used later, prefer `qwen3-vl:4b`/`8b` over text-only `qwen2.5-coder:7b`)
   - Implement `fetchAvailableModels(baseUrl, apiKey)` calling `GET {baseUrl}/models` (normalizing OpenAI `{ data: [{ id }] }` and stripping Gemini `models/` prefixes).
   - Provide a **discovered-models dropdown that also allows entering a custom model ID** (`<select>` + custom option or `<input list>` + `<datalist>` + `↻` refresh button).
   - Store API key in `sessionStorage` by default (with opt-in `"Remember key locally"` checkbox for `localStorage`); never export keys into `rig.json`, `.rigpack.json`, or IndexedDB models.
   - Add optional **Vision snapshot toggle (`📷 Send canvas`)** attaching a 512px PNG of `#cv` as OpenAI-compatible `image_url` (for Gemini Free / VL models) so the assistant can see poses, joints, and overlaps.

2. **Floating Icon + Live Animation Chat Drawer (`src/ui/ai-chat.js`)**
   - Remove `#aiDetails` from the left sidebar; replace with a **small floating icon button** at the bottom-right corner of `#cvWrap` (above the timeline) that toggles a non-blocking floating chat drawer (`min(360px, 92vw)` × `min(480px, 72vh)`).
   - Compact `⚙` settings strip inside chat header (Preset, Endpoint, API Key, Model dropdown + custom entry, `↻` discover).
   - Short rolling chat history + fresh live rig summary per turn + quick-action pills (`Critique pose`, `Polish clip`, `New clip`, `Fix hierarchy & Z`).
   - Support both conversational advice AND validated rig/clip JSON patches rendered with an explicit **`Apply to Rig`** button (calling `mark()` first so `Ctrl+Z` always undoes cleanly).

3. **Declutter the Left Menu (`index.html`, `styles.css`, `src/ui/app.js`)**
   - Keep 1 compact always-visible top header in `#side` (Model selector + `+ Upload` + `Save` + `Samples`).
   - Reorganize remaining controls into **3 clean tabs** to eliminate vertical clutter/scroll:
     - **`Pose`** (default): Animations + speed/FPS + Keyframes (scrub, list, ease, onion/dope) + Bone channels & Key Z.
     - **`Rig`**: Separate Limbs (`Detach`/`Snap`/`Isolate`/`Spread`/Groups) + Hierarchy & Part Authoring + Hardware/Color Match FX + Model actions (`folder`, `rename`, `dup`, `del`).
     - **`Export`**: `rig.json`, `.rigpack.json`, Poses PNG, Limbs PNG, Spritesheet Strip/Grid, Runtime JSON, DragonBones JSON (confirm with user whether to keep or drop DragonBones exporter), raw JSON textarea.

4. **Tests & Review Gate**
   - Add unit tests for `fetchAvailableModels()` normalization and chat-vs-patch parsing in `tests/core.test.mjs`, and run through `code-reviewer` per `AGENTS.md`.

## Other Next Steps
1. Connect https://github.com/Steinantonio/cutout-rigger to **Vercel** (or Render Static Site) for public preview / portfolio (`?sample=skeleton-boss`).
2. Confirm whether to keep or remove the optional DragonBones exporter button.
3. Audit the parallel-session weapon-variants block / `scripts/pack-rig.mjs` via `code-reviewer` when ready.
