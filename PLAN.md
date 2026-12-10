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

- [x] **Setup & Docs** — Repositório `C:\Trabalho\cutout-rigger`, `README.md`, `PLAN.md`, `docs/MODEL_FORMAT.md`.
- [x] **Wave 1 — Desacoplamento e Núcleo Modular** (`src/core/*`, `src/ui/stage.js`, `src/ui/timeline.js`, schema v3 + importador `rig-v2`, dummy procedural inicial).
- [x] **Wave 2 — Upload de Modelos, Biblioteca IndexedDB e Autoria de Rig** (`src/io/storage.js`, `src/io/slicer.js`, modal de upload multi-PNG / parts sheet auto-slicer / pasta / `.rigpack.json`, árvore de ossos + reparenting sem salto, CRUD de clipes).
- [ ] **Wave 3 — Ergonomia de Animação** (2-Bone IK, Floor Pin / Foot Lock, guia de escala in-game, FPS discreto 8/12/24, cópia de pose entre clipes, dope sheet compacto).
- [ ] **Wave 4 — Exportação para Pipeline + PWA** (exportador configurável de spritesheet strip/grid + JSON de frames, runtime JSON enxuto, manifest PWA instalável).

## Próximos passos
1. **GitHub upload & config (ask user):** once the base repo is committed, ask the user for GitHub repo settings (repo name, public/private visibility, remote URL), push the base to GitHub, and replace `GitHub URL TBD` across the tracked docs in `C:\Trabalho\masmorra-ia` (`.claude/launch.json`, `PLAN.md`, `docs/boss-skeleton-variant-spec.md`, `docs/rig-animation-plan.md`, `docs/session-handoff-2026-12-10.md`).
2. Após validação pelo operador em uso real com modelos do `masmorra-ia`, avançar para Wave 3 (2-Bone IK, Floor Pin, FPS discreto e dope sheet).
