# gsb2

gsb2 任务工作仓库。

## 离线快门预览与逐帧导出（`shutter_export/`）

面向高帧率透明 RGBA PNG 序列的离线快门（运动模糊）预览与低帧率版本导出。
核心约定：

- 输入帧 `i` 占据半开时间段 `[i / fps_in, (i+1) / fps_in)`；输入/输出帧率与
  快门长度均接受分数（如 `24000/1001`、`1/12`），时间运算用 `Fraction` 保持精确。
- 输出帧 `k` 的采样时刻为 `k / fps_out`；默认居中曝光窗口
  `[t - shutter/2, t + shutter/2)`（`--anchor start` 则为 `[t, t+shutter)`）。
- 曝光窗口与输入帧只部分相交时，按实际交集时长分配权重；快门为 0 时直接取
  采样时刻所属原帧（导出像素与原 PNG 完全一致）。
- `--cuts` 给定硬切边界后，采样时刻所属镜头（切点按半开归属新镜头）决定可用素材；
  窗口被片头/片尾/切点截短后在截断区间内重新归一化，`weights.csv` / `report.json`
  记录请求窗口、截断窗口、实际覆盖时间与每一帧的交集和精确权重。
- 合成在 sRGB→线性光后做预乘 alpha 的时间加权累积，再反预乘并编码；全透明像素中
  藏着的 RGB（例如某些导出器留下的杂色）对合成贡献为零，不会渗到运动边。
- 产物：`frames/frame_XXXX.png` 透明 RGBA 序列、`preview/frame_XXXX.png` 叠底预览
  （默认棋盘格，可用 `--background '#rrggbb'` / `r,g,b`）、`weights.csv` 逐帧权重表、
  `frames.csv` 汇总、`report.json` 精确有理数报告。

### 安装

```sh
python3 -m pip install -r requirements.txt
# 或（本仓库已建的沙箱虚拟环境）
./.venv-shutter/bin/python -m pip install -r requirements.txt
```

### 运行需求 5 的程序化对照演示（画匀速方块 + 中间硬切换色 + 像素/权重校验）

```sh
./.venv-shutter/bin/python scripts/make_demo.py
# 没有 .venv-shutter 时也可以：python3 scripts/make_demo.py（需先装依赖）
```

脚本会生成 8 帧 12fps、128×128 的红/蓝硬切方块序列（透明区预埋洋红杂色），
渲染 `two_half`（快门=1 个输入帧、居中压在帧边界上，恰好两个半帧、权重 1/2+1/2）、
`cut_truncate_A`（窗口跨切点但采样属上一镜，截短归一化为 1/5+4/5，蓝色下一镜被排除）、
`cut_boundary_B`（采样恰在切点，归下一镜）、`zero_frame`（零快门整帧原样）、
`tail_truncate`、`head_clip` 六个对照案例，再跑一遍完整 CLI，并逐项核对像素与权重；
报告写入 `demo/artifacts/VERIFICATION_REPORT.txt`，全部通过时退出码为 0。

### 对自己的序列导出

```sh
python -m shutter_export export \
  --input /path/to/frames \
  --output /path/to/out \
  --fps-in 12 --fps-out 6 \
  --shutter 1/12 --anchor center \
  --cuts 1/3 \
  --background checker:16
```

硬切也可放在文本文件里（每行一个秒数，支持 `#` 注释）：`--cuts-file cuts.txt`。

### 单元测试

```sh
./.venv-shutter/bin/python tests/test_core.py
```

仓库中另有 `renderer/`（独立的 Canvas 2D 场景基线，与本工具无关）。
