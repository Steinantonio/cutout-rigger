# Cutout Rigger

Editor leve de rigging e animação 2D cut-out para desenvolvimento de jogos. Zero dependências, zero build, 100% client-side (HTML + CSS + ES Modules).

## Rodando localmente

```powershell
python -I -m http.server 5280 --bind 127.0.0.1 --directory "C:\Trabalho\cutout-rigger"
```

Abra `http://127.0.0.1:5280/`.

> Também pode abrir via qualquer servidor estático (`npx serve`, VS Code Live Server, etc.). O acesso direto a pastas locais (`Open Folder` / `Ctrl+S`) usa File System Access API em `127.0.0.1` / `localhost` no Chrome e Edge.

## Recursos atuais

- **Engine 2D cut-out responsiva e leve**: renderização sob demanda (0% CPU parado), canvas HiDPI com `ResizeObserver`, hit-test com máscara alpha em 1/4 de resolução, `Pointer Events` com `setPointerCapture`.
- **Upload de modelos**:
  - **Múltiplos PNG/WebP**: arraste ou selecione as partes separadas para gerar ossos automaticamente.
  - **Parts Sheet (imagem única)**: auto-recorte automático por ilhas de transparência (alpha connected-components) + suporte opcional a `crops.json`.
  - **Pasta local ou `.rig.json` / `.rigpack.json`**: importa modelos prontos (incluindo retrocompatibilidade com `rig-v2.json` do `masmorra-ia`).
- **Biblioteca local (`IndexedDB`)**: salva vários modelos com suas imagens no navegador sem limite de 5 MB do `localStorage`.
- **Separação de membros (*Separate Limbs*)**:
  - **Detach / Re-attach (`U`)**: solta um osso para espaço de mundo sem salto visual e interpola suavemente entre keys preso ↔ solto.
  - **Isolate (`I`)**: move/rotaciona um osso sem arrastar seus filhos.
  - **Spread view (0–100%)**: vista explodida não-destrutiva para selecionar peças sobrepostas.
  - **Grupos, Solo, Hide in key e Export Separate Limbs**.
- **Autoria visual do rig e clipes**: criar/renomear/remover ossos, trocar `parent` mantendo posição mundial, trocar imagem de peça, criar/duplicar/editar animações (`dur`, `loop`, `physics`).

## Estrutura

```
cutout-rigger/
├─ index.html            # Shell da aplicação
├─ styles.css            # Layout responsivo + sidebar recolhível
├─ src/
│  ├─ core/
│  │  ├─ math.js         # Matrizes afins 2D, TRS e conversão mundo↔local
│  │  ├─ schema.js       # Formato agnóstico de modelo + importador rig-v2 + dummy inicial
│  │  └─ pose.js         # FK, interpolação de poses, detach cross-key e física paramétrica
│  ├─ io/
│  │  ├─ storage.js      # Biblioteca IndexedDB, File System Access API e pacotes .rigpack.json
│  │  └─ slicer.js       # Auto-recorte por ilhas de alpha + importação de PNGs/sheets
│  └─ ui/
│     ├─ stage.js        # Viewport HiDPI, render sob demanda, spread, hit-test e drag
│     ├─ timeline.js     # Strip de timeline HiDPI com scrub e drag de keyframes
│     └─ app.js          # Controlador principal, modal de upload, hierarquia e exportação
├─ docs/
│  └─ MODEL_FORMAT.md    # Especificação do schema v3 e compatibilidade rig-v2
├─ tests/
│  └─ core.test.mjs      # Testes automatizados de math, pose, schema e auto-slicer
└─ PLAN.md               # Plano de implementação em Waves
```

## Atalhos principais

| Tecla | Ação |
| --- | --- |
| `1–9` | Seleciona animação |
| `Space` | Play / Pause |
| `S` | Slow motion (0.25×) |
| `R` / `M` / `V` | Ferramenta Rotate / Move / Pan |
| `U` | Detach / Re-attach membro selecionado |
| `I` | Isolate (mover osso sem filhos) |
| `E` | Edit rig (pivôs e encaixes na pose rest) |
| `P` | Overlay de pivôs |
| `,` / `.` | Keyframe anterior / próximo |
| `A` / `D` (+`Shift`) | Rotaciona ±1° (±5°) |
| `+` / `-` / `0` / `F` | Zoom / Fit / Focus no osso |
| `\` | Recolher / expandir sidebar |
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+S` | Salvar no projeto/pasta |
