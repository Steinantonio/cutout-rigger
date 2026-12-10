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

## Próximos passos
1. Conectar https://github.com/Steinantonio/cutout-rigger na **Vercel** (ou Render Static Site) para preview público / portfólio (`?sample=skeleton-boss`).
2. Se desejar, auditar via `code-reviewer` o bloco extra de variantes de arma / `scripts/pack-rig.mjs` adicionado paralelamente no working tree.
