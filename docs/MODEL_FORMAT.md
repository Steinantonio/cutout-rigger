# Formato de Modelo (`rig.json` / `.rigpack.json`)

O **Cutout Rigger** usa um formato JSON agnóstico de personagem (`version: 3`), mantendo compatibilidade de leitura com o formato legado `rig-v2.json` (`{ rig: { bones }, anims }`).

## Schema v3 (`rig.json`)

```json
{
  "version": 3,
  "meta": {
    "name": "skeleton-boss",
    "floorBones": ["shinR", "footL"],
    "floorPad": 4,
    "swapPairs": [["femurL", "femurR"], ["shinL", "shinR"]],
    "export": {
      "size": 1024,
      "groundY": 975,
      "figureH": 560,
      "frames": [
        ["idle", 0],
        ["strike", 0.532]
      ]
    }
  },
  "bones": {
    "root": { "parent": null, "img": null, "pivot": [0, 0], "pos": [0, 0], "rest": { "r": 0, "s": 1 }, "z": 0 },
    "torso": { "parent": "root", "img": "ribcage", "pivot": [408, 440], "pos": [0, 0], "rest": { "r": 0, "s": 1 }, "z": 5 }
  },
  "groups": [
    { "name": "torso", "bones": ["torso"] }
  ],
  "anims": {
    "idle": {
      "dur": 2.0,
      "loop": true,
      "keys": [
        { "u": 0, "p": {} },
        { "u": 0.5, "ease": "inOutSine", "p": { "torso": { "r": 3 } } },
        { "u": 1, "ease": "inOutSine", "p": {} }
      ]
    },
    "dead": {
      "dur": 2.8,
      "loop": false,
      "physics": true,
      "physicsConfig": { "seed": 11, "gravity": 2600 }
    }
  }
}
```

## Canais de keyframe (`k.p[bone]`)

| Campo | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `r` | `number` | `0` | Rotação relativa em graus (sentido horário) |
| `x`, `y` | `number` | `0` | Deslocamento em px no espaço do pai (ou mundo se `sep: 1`) |
| `s` | `number` | `1` | Multiplicador de escala |
| `z` | `number` | `bone.z` | Override absoluto de ordem de desenho (step no ponto médio) |
| `sep` | `0 \| 1` | `0` | `1` = membro destacado em espaço de mundo |
| `hide` | `0 \| 1` | `0` | `1` = membro oculto neste keyframe |

## Pacote portátil (`.rigpack.json`)

Idêntico ao `rig.json`, acrescido de:

```json
{
  "assets": {
    "ribcage": "data:image/png;base64,...",
    "skull": "data:image/png;base64,..."
  }
}
```

Permite subir um modelo completo (rig + animações + todas as imagens) em um único arquivo via upload ou drag-and-drop.
