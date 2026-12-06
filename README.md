# gsb2

gsb2 任务工作仓库。

- `renderer/` — 独立 Canvas 2D 场景基线(无依赖 JS)。
- `chroma_proof/` + `PROOF.md` — **小屏广告 JPEG 色度采样本地校样命令**(Python):
  4:4:4 / 4:2:2 / 4:2:0 同质量对比、文件回读采样因子、像素级放大对照、
  Y/Cb/Cr 共享量程差异图、像素线原值/回读/误差、whole 与 crop 两种交付方式、
  多图作业与坏输入清单、合成等亮异色细线 + 无色细字 + 奇数尺寸样图。

快速开始:

```sh
./scripts/setup_venv.sh   # 或 python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
./scripts/demo.sh         # 生成 samples/ 样图并跑完整演示, 产出 proof_out/demo/index.html
```

完整用法与作业 JSON 格式见 [PROOF.md](PROOF.md)。测试:

```sh
.venv/bin/python -m unittest discover -s tests -v
```
