# Cutout Rigger — Project Agent Rules

## Mandatory Code Review Gate
Before finalizing, committing, or pushing any code delivery in this repository:
1. Invoke a dedicated read-only `code-reviewer` subagent (define one via `define_subagent` with `EnableWriteTools: false` if not yet defined in the session).
2. The reviewer must audit all modified/created files against:
   - **Correctness & Edge Cases**: matrix math (`NaN`/`Infinity`/divide-by-zero), bone parenting cycle safety, undo/redo and loop-sync consistency, IndexedDB / File System Access API fallbacks.
   - **Contract & DOM Integrity**: ES module imports/exports, callback signatures, and `index.html` DOM IDs.
   - **Lightweight & Performance**: zero external dependencies, on-demand dirty-flag rendering (0% idle CPU), DPR ≤ 2, no per-mousemove storage thrashing, no memory/objectURL leaks.
   - **Security & Hygiene**: no unsafe `innerHTML` with user-supplied filenames/model/bone names, no character-specific hardcoding leaking into `src/core/`.
   - **Tests**: `node --test tests/core.test.mjs` covers the change and passes.
3. Fix all **Blockers / Bugs** flagged by the reviewer and re-verify before committing.
