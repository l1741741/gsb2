"""开发期算法对照：用 scipy/skimage 的 EDT + watershed 校验 grainmeter 的分割。

仅在装有 numpy/scipy/scikit-image 的环境运行（仓库运行时不依赖它们）：
    .venv/bin/python tests/oracle_check.py

对照内容：同一批自动种子下，grainmeter 确定性洪泛与 skimage watershed 的
区域数、标签空间重合度、边界位置差异。
"""

from __future__ import annotations

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import numpy as np  # noqa: E402
from scipy import ndimage as ndi  # noqa: E402
from skimage.segmentation import watershed  # noqa: E402

from grainmeter.engine import build_bundle, load_gray_and_mask  # noqa: E402
from grainmeter.geom import edt_squared_to_background, find_auto_seeds, label_components  # noqa: E402
from grainmeter.metrics import Calibration  # noqa: E402
from grainmeter.samplegen import SCENARIOS, generate_samples  # noqa: E402
from grainmeter.seeds import make_registry  # noqa: E402


def main() -> int:
    sample_dir = os.path.join(ROOT, "samples")
    if not os.path.isdir(sample_dir) or not os.path.exists(os.path.join(sample_dir, "double_touch", "mask.png")):
        generate_samples(sample_dir)

    all_ok = True
    for key in SCENARIOS:
        d = os.path.join(sample_dir, key)
        gray, mask, w, h, _ = load_gray_and_mask(
            os.path.join(d, "gray.png"), os.path.join(d, "mask.png"))
        m = np.asarray(mask, dtype=np.uint8).reshape(h, w)

        # 我的自动种子
        comp_of, comps = label_components(mask, w, h)
        d2 = edt_squared_to_background(mask, w, h)
        auto = find_auto_seeds(mask, w, h, comp_of, comps, d2)
        seeds = make_registry([], auto_seeds=auto)
        bundle = build_bundle(gray, mask, w, h, Calibration(1.0, "px"), seeds, params={})
        mine = np.asarray(bundle.label_map, dtype=np.int64).reshape(h, w)
        my_labels = sorted(set(bundle.label_map) - {0})

        # skimage oracle：补零边 EDT（与我的补边语义一致）
        mp = np.pad(m, 1, constant_values=0)
        dist = ndi.distance_transform_edt(mp)
        dist = dist[1:-1, 1:-1]
        markers = np.zeros((h, w), dtype=np.int32)
        for i, s in enumerate(seeds, start=1):
            markers[s.py, s.px] = i
        ora = watershed(-dist, markers, mask=m, watershed_line=False)
        ora_labels = sorted(set(np.unique(ora)) - {0})

        # 标签匹配 + 重合度
        overlap = {}
        for a, b in zip(mine.ravel(), ora.ravel()):
            if a and b:
                overlap[(int(a), int(b))] = overlap.get((int(a), int(b)), 0) + 1
        print(f"\n[{key}] 我的区域={my_labels}  oracle区域={ora_labels}  种子={[(s.x,s.y) for s in seeds]}")
        for ml in my_labels:
            row = [(ol, c) for (a, ol), c in overlap.items() if a == ml]
            row.sort(key=lambda t: -t[1])
            area = int((mine == ml).sum())
            top = row[0] if row else (None, 0)
            frac = top[1] / area if area else 0
            print(f"  我的标签 {ml:>2} area={area:>6} -> oracle {top[0]} 重合 {top[1]} ({frac:.3f})")
            if frac < 0.85:
                all_ok = False
                print("  !! 重合度低于 0.85")

        # 边界像素距离差异：我的内部分界 vs oracle 分界
        def boundaries(lab):
            b = np.zeros_like(lab, dtype=bool)
            b[:, 1:] |= lab[:, 1:] != lab[:, :-1]
            b[1:, :] |= lab[1:, :] != lab[:-1, :]
            return b & (lab != 0) & (np.roll(lab, 1, 0) != 0)  # 粗略
        bm = boundaries(mine)
        bo = boundaries(ora)
        # 只比较内部边界（两侧都非零）
        internal_m = np.zeros((h, w), bool)
        internal_o = np.zeros((h, w), bool)
        for y in range(h):
            for x in range(w):
                if mine[y, x] and x+1 < w and mine[y, x+1] and mine[y, x] != mine[y, x+1]:
                    internal_m[y, x] = internal_m[y, x+1] = True
                if mine[y, x] and y+1 < h and mine[y+1, x] and mine[y, x] != mine[y+1, x]:
                    internal_m[y, x] = internal_m[y+1, x] = True
                if ora[y, x] and x+1 < w and ora[y, x+1] and ora[y, x] != ora[y, x+1]:
                    internal_o[y, x] = internal_o[y, x+1] = True
                if ora[y, x] and y+1 < h and ora[y+1, x] and ora[y, x] != ora[y+1, x]:
                    internal_o[y, x] = internal_o[y+1, x] = True
        # 边界集合的对称距离（膨胀容差 2px）
        dm = ndi.distance_transform_edt(~internal_o)
        do = ndi.distance_transform_edt(~internal_m)
        if internal_m.any() and internal_o.any():
            mean_dist_m_to_o = float(dm[internal_m].mean())
            mean_dist_o_to_m = float(do[internal_o].mean())
            print(f"  内部边界像素数 我={int(internal_m.sum())} oracle={int(internal_o.sum())} "
                  f"平均最近距离 {mean_dist_m_to_o:.2f}/{mean_dist_o_to_m:.2f} px")

    print("\nORACLE CHECK", "PASS" if all_ok else "HAS-WEAK-MATCH")
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
