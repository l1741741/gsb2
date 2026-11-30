# looptuner — PCM WAV 离线循环接点筛选与导出

纯 Python 标准库实现(无需 numpy / 第三方依赖),用于把一段 PCM WAV 处理成
可无缝循环的背景音效。命令行先筛出可试听接点,剪辑锁定其中一个再导出。

## 处理模型

所有位置以源文件采样帧为单位,各声道始终使用同一对首尾位置:

- `head` / `tail`:循环头、尾位置,源区间 `[head, tail)` 决定成品长度 `L = tail - head`
- `overlap`(O):重叠长度。成品保留区间内全部 L 帧,只把末尾 O 帧替换为交叉淡化——
  圈头材料(源 `[head, head+O)`)淡出、尾后材料(源 `[tail, tail+O)`)淡入
- 成品时长 `L` 只由 `head/tail` 决定,与重叠长度无关;重叠只改变接缝附近 O 帧
- 约束:`tail + O <= nframes`(重叠区不超出文件尾),`O <= L`

淡化曲线默认等功率(`equal_power`),可选线性(`linear`)。因为圈头样本
`loop[0] == src[head]` 不被覆盖、圈尾落在尾后材料上,把成品逐次拼放时,
每个接点两侧取到的就是同一对边界样本——试听文件的接点与实际循环文件完全一致。

## 指标(按声道分别计算,候选取各声道最大值)

| 指标 | 含义 |
| --- | --- |
| `jump` | 接缝两端样本跳变 `|loop[L-1] - loop[0]|`(归一化满刻度) |
| `blend_mismatch` | 圈头段 `[h,h+O)` 与尾后段 `[t,t+O)` 的 RMS 差异 |
| `pre/post_level_db` | 接缝前后 20ms 短时电平;`level_delta_db` 为差值,正值=突响 |
| `min_blend_level_db` | 重叠区内 10ms 帧的最低电平,用于发现明显消音/跌落 |
| `ref_level_db` | 头尾窗口 100ms RMS 的较大者,作为参考电平与静音判定基准 |
| `peak` | 成品该声道峰值,配合导出时的越界夹住计数检查峰值溢出 |
| `worst` | 该声道最明显的不连续类型及其原始值 |

成本是上述指标的加权和;一侧电平高不会掩盖另一侧接坏(取声道最大值),
静音候选默认不进入可选列表(`--allow-silent` 可放开),不会挤掉有声候选。

质量门限默认值(均可被 scan 参数覆盖):

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--max-jump` | 0.05 | 最大接缝样本跳变 |
| `--max-mismatch` | 0.10 | 最大重叠失配 RMS |
| `--max-level-db` | 3.0 | 最大前后电平差 dB |
| `--dip-db` | 20.0 | 重叠区相对参考电平的最大跌落 dB |
| `--silence-floor-db` | -55.0 | 静音判定电平 |

时长是硬门限:按实际重叠处理后仍满足 `目标时长 ± 容许偏差` 的候选才进入列表。
没有候选时,输出最接近的位置对及各自不满足的条件(时长偏差或具体质量门限)。

## 命令

推荐用隔离模式入口(任意目录可调用,不加载用户 site-packages):

```bash
python3 -I /path/to/repo/bin/looptuner <子命令> ...
# 或在仓库根目录:
python3 -m looptuner <子命令> ...
```

```bash
# 1. 扫描:给定首尾窗口中心/半宽、目标时长与容许偏差
python3 -m looptuner scan input.wav \
    --head 1.0 --tail 4.2 --head-window 0.15 --tail-window 0.15 \
    --duration 3.2 --tolerance 0.03 \
    --overlap-min 0.02 --overlap-max 0.12 --step 0.005 \
    -s session.json

# 2. 查看 / 锁定一个候选试听
python3 -m looptuner list -s session.json
python3 -m looptuner lock c0001 -s session.json

# 3. 微调重叠长度(按实际处理重新评分,可能降级为接近项)
python3 -m looptuner tune --overlap 0.08 -s session.json
python3 -m looptuner report -s session.json

# 4. 导出单圈循环 + 连续三圈试听 + 报告 JSON
python3 -m looptuner export -o build/ -s session.json
```

时间参数默认按秒,也支持 `2400smp` 这种采样帧写法。`scan` 无可选候选、
`tune/report` 命中接近项时退出码为 2;参数/IO 错误退出码为 1。

## 导出物与溯源

每个候选导出三个文件(保持源采样率、声道数、位深,不修改源文件):

- `<stem>.loop.wav`:单圈循环成品
- `<stem>.preview3x.wav`:成品逐次拼放三遍的短试听,接点与循环文件逐次一致
- `<stem>.report.json`:源文件路径与 sha256、源采样区间 `[head, tail)`、
  重叠长度、成品/试听帧数与时长、交叉淡化曲线、写回时被夹住的越界样本数

会话 JSON 记录源文件 sha256,再次打开时若源文件已变化会拒绝运行;
文件中不写时间戳,相同输入与参数反复 `scan/export` 产出字节一致的结果。

## 本地样例

```bash
python3 examples/generate_samples.py            # 固定种子,字节可复现
```

- `samples/generated/phrase.wav`:两声道相位不一致的重复乐句,存在可循环接点
- `samples/generated/loud_tail.wav`:尾部 1.2s 响度翻倍,接缝前后电平突变
- `samples/generated/no_solution.wav`:非周期滑音,配合不可达目标时长(如 3.37s±0.01s)演示无解报告

## 测试

```bash
python3 -m unittest discover -s tests -v
```

覆盖:8/16/24/32 位 PCM 读写与裁剪计数、成品边界与三圈接点自检、
单声道接坏不被另一侧掩盖、静音不挤占有声候选、无解时长接近项、
响度突变门限、CLI 全流程、峰值溢出计数、重复导出字节一致、源文件不被修改。
