# gsb2

任务工作仓库。

## 模块

- `renderer/` — 无依赖的 Canvas 2D 场景图示例（JavaScript）。
- `bayer_repair/` — Bayer 去马赛克前坏点离线修补工具（Python）。
  仅用同色位参考、边缘感知、16 位 PNG 工作流，详见
  [`bayer_repair/README.md`](bayer_repair/README.md)。

## Bayer 坏点修补快速上手

```sh
python3 -m venv .venv
.venv/bin/pip install -e '.[test]'

.venv/bin/python -m bayer_repair generate out/sample
.venv/bin/python -m bayer_repair repair \
    out/sample/crop_even/crop.png \
    out/sample/crop_even/defects_sensor.csv \
    -o out/fixed.png --report out/report.csv \
    --unprocessed out/unprocessed.csv --preview out/preview.png \
    --pattern RGGB --origin 4,6 --frame sensor

.venv/bin/python -m pytest
```
