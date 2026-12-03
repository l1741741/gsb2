# 两份核对小样

`make_samples.py` 用纯标准库当场绘制并编码两份场景，每份各产出 **GIF** 与
**APNG** 两个版本（共 4 个文件），并写 `manifest.json`（探针期望值、边界核对参数）。

```sh
python3 samples/make_samples.py     # 产物：samples/assets/
python3 samples/verify_samples.py   # 自动核对（118 项；有 ffmpeg 时加做独立对照）
```

`verify_samples.py` 会重新生成小样，把产物放到 `samples/verify_out/`
（已被 `.gitignore` 忽略），逐项检查后打印 `PASS/FAIL` 汇总，全部通过时退出码 0。
它只依赖 Python 标准库；`ffmpeg` 仅用于可选的第三方逐帧对照（本机已验证
ffmpeg 9 下四份小样与本工具结果 alpha 全同、预乘颜色最大差 0）。

## 小样一：`sample_restore` —— 局部帧结束后的恢复

`sample_restore.gif` / `sample_restore.apng`，画布 200×140，5 帧，每帧 100ms。

| 帧(1起) | 矩形 | 内容 | disposal | 检验点 |
|---|---|---|---|---|
| 1 | 全屏 | 蓝色画板 + 浅蓝面板 + 白色圆形 logo + 眼睛 | leave | 完整底景 |
| 2 | (56,36,88,44) | 黄色徽章 + 深色标签 | **restore_previous**（GIF 3 / APNG 2） | 徽章显示；结束后矩形还原成帧 1 底景 |
| 3 | (92,60,16,16) | 红色小点 | leave | 红点留在底景上 |
| 4 | (88,56,24,24) | 绿色补丁（内缩 1px，带透明边） | **restore_background**（GIF 2 / APNG 1） | 补丁显示；结束后整个矩形清成透明，在底景上打出 24×24 的洞 |
| 5 | (92,64,20,20) | 蓝色小方块（带透明边） | leave | 蓝块落在清空洞内；洞的其余部分必须是 `(0,0,0,0)`；洞外底景与 logo 完好 |

关键像素核对（`verify_samples.py` 已自动断言）：

- 第 5 帧 `(90,58)`、`(93,65)` → `(0,0,0,0)`：背景恢复清洞 + 局部帧透明像素不填充；
- 第 5 帧 `(102,74)` → `(40,90,220,255)`：洞里的蓝方块；
- 第 5 帧 `(150,70)` → `(110,165,225,255)`、`(20,120)` → `(64,120,190,255)`、
  `(100,85)` → `(255,255,255,255)`：清除矩形之外的底景/logo 未被误伤；
- 第 3 帧 `(100,68)` 是红点、第 4 帧同点是绿补丁：证明帧序与叠加正确。

## 小样二：`sample_alpha` —— 半透明叠加与不等时长

`sample_alpha.apng`（主检验，真 alpha）与 `sample_alpha.gif`（同节奏的
1-bit 透明等价版），画布 160×120，5 帧。

APNG 时间（`fcTL` delay 分数，内部按毫秒精确累计）：

| 帧 | delay_num/den | 有效时长 | 内容与混合 |
|---|---|---|---|
| 1 | 10/100 | 100ms | 不透明浅底 `(235,238,245)` + 蓝圆 + 红块 |
| 2 | 25/100 | 250ms（不等长） | 半透明绿幕 `(0,180,80,128)`，**OVER** |
| 3 | 1/30 | **100/3 ≈ 33.333ms**（分数延迟） | 半透明橙块 `(255,140,0,96)`，OVER |
| 4 | 0/100 | 原始 0 → **固定规则替换为 100ms** | 半透明紫块 `(150,0,200,128)`，**blend=SOURCE 整区替换** |
| 5 | 12/100 | 120ms | 半透明白高光 `(255,255,255,64)`，OVER |

关键核对：

- 第 4 帧 `(20,20)`、`(35,35)` 必须**精确等于** `(150,0,200,128)`：
  SOURCE 替换保留半透明 alpha，并盖掉第 1 帧的不透明红块；
- 第 2/3/5 帧的半透明叠加像素与独立浮点 source-over 参考相差 ≤1
  （脚本里用 `blend_over` 探针自动计算），且与 ffmpeg 逐像素一致；
- 时间表 `timeline.csv` 第 4 行 `zero_delay_substituted=true`、
  `delay_ms_raw_exact=0`、`duration_ms_exact=100`，原始描述
  `delay_num=0,delay_den=100` 可追溯；
- GIF 版第 4 帧 `delay_cs=0` 同样触发零延时规则；GIF 只有 1-bit 透明，
  所以半透明配色换成不透明等价色，用于覆盖 GIF 路径的不等时长与零延时。

## 跨循环边界核对（人工方式）

```sh
python3 ../extract_frames.py assets/sample_restore.gif -o /tmp/loop2 --plays 2
# 1) 共 10 张 PNG；第二轮首图 0006.png 与第一轮首图 0001.png 逐字节相同，
#    且与不带 --plays 的单独播放首图相同：
python3 ../extract_frames.py assets/sample_restore.gif -o /tmp/loop1 >/dev/null
cmp /tmp/loop1/0001.png /tmp/loop2/0001.png && echo "round0 first == single"
cmp /tmp/loop2/0001.png /tmp/loop2/0006.png && echo "round1 first == round0 first"
# 2) 时间轴在 500ms 处首尾相接，loop 字段分别为 0/1：
python3 - <<'PY'
import json
tl=json.load(open('/tmp/loop2/timeline.json'))
r=tl['frames']
assert len(r)==10
assert r[4]['end_ms_exact']=='500' and r[5]['start_ms_exact']=='500'
assert r[0]['sources'][0]['loop']==0 and r[5]['sources'][0]['loop']==1
print('cross-loop boundary OK')
PY
```

含义：连续展开时时间是连续累加的（边界时刻 500ms 正好是第 6 个片段的
起点），而每一轮的画面都由同一确定性展平状态机从初始画布重放，所以每轮
第一张图与单独播放一致，不会把上一轮最后一帧的 disposal 残留带进下一轮。

## 只截尾帧一部分核对（人工方式）

```sh
python3 ../extract_frames.py assets/sample_alpha.apng -o /tmp/full >/dev/null
# 最后一帧(原帧5)区间 [1450/3, 1810/3) ms；570ms 落在其内部：
python3 ../extract_frames.py assets/sample_alpha.apng -o /tmp/tail --start-ms 570
# 结果只有 1 张图；时长被截成 100/3 ms；画面仍是完整的第 5 帧：
ls /tmp/tail/*.png | wc -l                      # 1
cmp /tmp/tail/0001.png /tmp/full/0005.png && echo "tail frame picture identical"
python3 - <<'PY'
import json
f=json.load(open('/tmp/tail/timeline.json'))['frames'][0]
assert f['sources'][0]['source_frame_number']==5
assert f['duration_ms_exact']=='100/3'
print('tail partial duration OK:', f['duration_ms_exact'], 'ms')
PY
```

另外两个边界写法也值得一试：

```sh
# 起点正好在尾帧切换点 1450/3：进入最后一帧，保留完整 120ms
python3 ../extract_frames.py assets/sample_alpha.apng -o /tmp/edge --start-ms 1450/3
# 终点 300ms 切在第 2 帧中间：得到 2 张，时长 100 与 200（250 的前 200）
python3 ../extract_frames.py assets/sample_alpha.apng -o /tmp/mid --end-ms 300
```

## 损坏输入安全核对（人工方式）

```sh
cp assets/sample_restore.gif /tmp/bad.gif
head -c 200 assets/sample_restore.gif > /tmp/trunc.gif     # 截断
python3 ../extract_frames.py /tmp/trunc.gif -o /tmp/prev_out; echo "rc=$?"
python3 ../extract_frames.py assets/sample_restore.gif -o /tmp/prev_out >/dev/null  # 先有一份好成品
find /tmp/prev_out -type f -exec shasum {} + > /tmp/before.txt
python3 ../extract_frames.py /tmp/trunc.gif -o /tmp/prev_out; echo "corrupt rc=$?"  # 期望 2
find /tmp/prev_out -type f -exec shasum {} + > /tmp/after.txt
diff /tmp/before.txt /tmp/after.txt && echo "previous outputs preserved"
```

`verify_samples.py` 把上述全部（含 CRC 损坏 APNG、非图像文件、不存在路径、
暂存残留检查）自动化了。
