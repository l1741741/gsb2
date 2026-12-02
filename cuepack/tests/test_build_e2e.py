"""端到端测试：用可生成的定点脉冲 + 短视频验证题面五条要求。

覆盖：
- 样本级精确源段（ffmpeg 抽取 vs 生成器原始 PCM 逐样本比对）；
- 边界补静音/裁切与清单实际来源时间；
- 相邻冲突消解后互不混入对方标记声（逐样本 + 频率扫描双保险）；
- 提示音局部时间 ↔ 全片时间、可检测、可复检；
- 单条失败隔离、补做、已校验结果保留与确定性重建；
- 多声道源 → 立体声下混 / source 直通的声道兼容；
- CLI 子进程完整路径与 AAC/MP4 真实容器冒烟。
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from cuepack import audio, builder, cli, fixtures
from cuepack.config import load_config
from cuepack.timeutil import to_samples

PKG_ROOT = Path(__file__).resolve().parents[1]  # cuepack/
RUN_PY = PKG_ROOT / "run.py"
SR = 48000


def quiet(_msg=""):
    return None


class WorkspaceTestCase(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.ws = Path(self._td.name)

    def tearDown(self):
        self._td.cleanup()

    def make_video(self, duration, events, channels=2, name="video.mkv"):
        video, _wav, samples = fixtures.make_video_fixture(
            self.ws, duration_sec=duration, sample_rate=SR, channels=channels,
            events=events, video_name=name,
        )
        return video, samples

    def write_config(self, rows, overrides=None, name="cuepack.json",
                     video="video.mkv", out_dir="out"):
        fixtures.write_table_csv(self.ws / "intervals.csv", rows)
        data = {
            "video": video,
            "table": "intervals.csv",
            "out_dir": out_dir,
            "sample_rate": SR,
            "channels": 2,
            "edge_policy": "pad",
            "adjacency_policy": "trim",
            "cue_overlap": "mix",
        }
        if overrides:
            data.update(overrides)
        cfg_path = fixtures.write_config_json(self.ws / name, data)
        return load_config(cfg_path)

    def manifest(self):
        import csv
        with (self.ws / "out" / "manifest.csv").open(encoding="utf-8-sig") as fh:
            return {r["id"]: r for r in csv.DictReader(fh)}


class TestExactSourceAndManifest(WorkspaceTestCase):
    def test_extraction_is_sample_exact_and_manifest_times(self):
        events = [
            fixtures.MarkerEvent(2.0, 1000.0, 0.05, channel=0),
            fixtures.MarkerEvent(4.0, 1500.0, 0.05, channel=1),
        ]
        _video, src = self.make_video(6.0, events)
        rows = [{
            "id": "T1", "name": "精确段", "start": "2.0", "end": "3.0",
            "pad_before": "0.5", "pad_after": "0.5",
            "cue": "beep", "cue_at": "start",
        }]
        cfg = self.write_config(rows)

        # 1) 直接抽取 [1.5,3.5] 必须与生成器原始 PCM 切片逐样本一致
        ff = shutil.which("ffmpeg")
        raw = audio.extract_window_raw(self.ws / "video.mkv", 1.5, 3.5, SR, 2, ff)
        i0, i1 = to_samples(1.5, SR) * 2, to_samples(3.5, SR) * 2
        self.assertEqual(list(raw), list(src[i0:i1]))

        # 2) 整批构建成功
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)
        self.assertEqual(report.built, ["T1"])

        wav = self.ws / "out" / "tracks" / "T1.wav"
        sr, ch, out = audio.read_wav(wav)
        self.assertEqual((sr, ch), (SR, 2))
        self.assertEqual(len(out) // ch, 96000)  # 2.0s 规范窗口

        # 3) 未被提示音覆盖的区域与源段逐样本一致（提示音只落在局部 0.5s 起 0.2s）
        cue_start = to_samples(0.5, SR)          # 24000
        cue_span = to_samples(0.2, SR)           # 9600
        self.assertEqual(list(out[: cue_start * ch]), list(src[i0:i0 + cue_start * ch]))
        tail_frame = cue_start + cue_span
        self.assertEqual(
            list(out[tail_frame * ch:]),
            list(src[i0 + tail_frame * ch: i1]),
        )

        # 4) 提示音在精确局部位置可检测
        hit, ratio, level = audio.tone_present(
            out, ch, sr, 880.0, cue_start, cue_span)
        self.assertTrue(hit, f"cue not detected ratio={ratio} level={level}")

        # 5) 清单同时给出实际来源时间、局部时间与全片时间
        m = self.manifest()["T1"]
        self.assertEqual(m["status"], "validated")
        self.assertEqual(m["actual_src_in_sec"], "1.500000")
        self.assertEqual(m["actual_src_out_sec"], "3.500000")
        self.assertEqual(m["requested_src_in_sec"], "1.500000")
        self.assertEqual(m["primary_cue_local_sec"], "0.500")
        self.assertEqual(m["primary_cue_film_sec"], "2.000")
        cues_json = json.loads(m["cue_events_json"])
        self.assertEqual(cues_json[0]["local_sample"], 24000)
        self.assertEqual(cues_json[0]["film_sample"], 96000)

        # 逐提示音时间对照表
        import csv as _csv
        with (self.ws / "out" / "cue_timeline.csv").open(encoding="utf-8-sig") as fh:
            timeline = list(_csv.DictReader(fh))
        self.assertEqual(len(timeline), 1)
        self.assertEqual(timeline[0]["id"], "T1")
        self.assertEqual(timeline[0]["local_sec"], "0.5")
        self.assertEqual(timeline[0]["film_sec"], "2.0")
        self.assertEqual(timeline[0]["detect_freq"], "880.0")

        # 6) verify 子系统复检通过
        ok, results = builder.run_verify(cfg, log=quiet)
        self.assertTrue(ok, results)


class TestAdjacencyIsolation(WorkspaceTestCase):
    ROWS = [
        {"id": "A", "name": "相邻A", "start": "3.0", "end": "3.5",
         "pad_before": "0.5", "pad_after": "1.2", "cue": "", "cue_at": "start"},
        {"id": "B", "name": "相邻B", "start": "4.0", "end": "4.5",
         "pad_before": "1.0", "pad_after": "1.0", "cue": "", "cue_at": "start"},
    ]
    EVENTS = [
        fixtures.MarkerEvent(3.0, 1000.0, 0.05, channel=0, amp=0.8),
        fixtures.MarkerEvent(4.0, 1900.0, 0.05, channel=1, amp=0.8),
    ]

    def test_trim_mode_exact_disjoint_source_segments(self):
        _v, src = self.make_video(12.0, self.EVENTS)
        cfg = self.write_config(self.ROWS, overrides={"adjacency_policy": "trim"})
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)

        _sr, ch_a, a = audio.read_wav(self.ws / "out" / "tracks" / "A.wav")
        _sr2, ch_b, b = audio.read_wav(self.ws / "out" / "tracks" / "B.wav")
        self.assertEqual(ch_a, 2)
        # A = 源 [2.5, 3.85]（切点 3.85 夹在练习间隙 [3.5,4.0]）
        self.assertEqual(len(a) // ch_a, 64800)
        self.assertEqual(list(a), list(src[to_samples(2.5, SR) * 2:to_samples(3.85, SR) * 2]))
        # B = 源 [3.85, 5.5]
        self.assertEqual(len(b) // ch_b, 79200)
        self.assertEqual(list(b), list(src[to_samples(3.85, SR) * 2:to_samples(5.5, SR) * 2]))

        # 频率扫描双保险：对方的标记频率不得出现
        self.assertEqual(audio.scan_tone(a, ch_a, SR, 1900.0, ratio_threshold=3.0), [])
        self.assertEqual(audio.scan_tone(b, ch_b, SR, 1000.0, ratio_threshold=3.0), [])
        # 各自标记在期望局部位置附近
        hits_a = audio.scan_tone(a, ch_a, SR, 1000.0, ratio_threshold=2.5)
        self.assertTrue(any(0.45 <= s <= 0.55 for s, _e in hits_a), hits_a)
        hits_b = audio.scan_tone(b, ch_b, SR, 1900.0, ratio_threshold=2.5)
        self.assertTrue(any(0.10 <= s <= 0.22 for s, _e in hits_b), hits_b)

        m = self.manifest()
        self.assertEqual(m["A"]["trimmed_after_sec"], "0.850000")
        self.assertEqual(m["B"]["trimmed_before_sec"], "0.850000")
        self.assertIn("adjacent:B@3.850s", m["A"]["edge_notes"])

    def test_pad_mode_fills_silence_but_keeps_disjoint_sources(self):
        _v, src = self.make_video(12.0, self.EVENTS)
        cfg = self.write_config(
            self.ROWS,
            overrides={"adjacency_policy": "pad", "out_dir": "out_pad"},
            name="cuepack_pad.json",
        )
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)

        _sr, ch_a, a = audio.read_wav(self.ws / "out_pad" / "tracks" / "A.wav")
        _sr2, ch_b, b = audio.read_wav(self.ws / "out_pad" / "tracks" / "B.wav")
        # A 规范长度 2.2s：前 1.35s 源 + 后 0.85s 补静
        self.assertEqual(len(a) // ch_a, 105600)
        a_src_frames = 64800
        self.assertEqual(list(a[: a_src_frames * ch_a]),
                         list(src[to_samples(2.5, SR) * 2:to_samples(3.85, SR) * 2]))
        self.assertTrue(all(v == 0 for v in a[a_src_frames * ch_a:]))
        # B 规范长度 2.5s：前 0.85s 补静 + 1.65s 源
        self.assertEqual(len(b) // ch_b, 120000)
        b_pad = 40800
        self.assertTrue(all(v == 0 for v in b[: b_pad * ch_b]))
        self.assertEqual(
            list(b[b_pad * ch_b:]),
            list(src[to_samples(3.85, SR) * 2:to_samples(5.5, SR) * 2]),
        )
        # 补静策略同样不混入对方标记
        self.assertEqual(audio.scan_tone(a, ch_a, SR, 1900.0, ratio_threshold=3.0), [])
        self.assertEqual(audio.scan_tone(b, ch_b, SR, 1000.0, ratio_threshold=3.0), [])

        import csv
        with (self.ws / "out_pad" / "manifest.csv").open(encoding="utf-8-sig") as fh:
            m = {r["id"]: r for r in csv.DictReader(fh)}
        self.assertEqual(m["A"]["silence_after_sec"], "0.850000")
        self.assertEqual(m["B"]["silence_before_sec"], "0.850000")
        self.assertEqual(m["A"]["trimmed_after_sec"], "0.000000")


class TestFailureIsolationAndRedo(WorkspaceTestCase):
    def test_one_bad_item_does_not_block_batch_and_can_redone(self):
        self.make_video(8.0, [
            fixtures.MarkerEvent(1.0, 900.0, 0.05, 0),
            fixtures.MarkerEvent(3.0, 1100.0, 0.05, 0),
        ])
        rows = [
            {"id": "P1", "start": "1.0", "end": "1.5", "pad_before": "0.2",
             "pad_after": "0.2", "cue": "beep"},
            {"id": "P2", "start": "2.0", "end": "2.5", "pad_before": "0.2",
             "pad_after": "0.2", "cue": "missing_cue.wav"},
            {"id": "P3", "start": "3.0", "end": "3.5", "pad_before": "0.2",
             "pad_after": "0.2", "cue": "beep"},
        ]
        cfg = self.write_config(rows)

        report = builder.run_build(cfg, log=quiet)
        self.assertFalse(report.ok)
        self.assertEqual([f["id"] for f in report.failed], ["P2"])
        self.assertEqual(report.failed[0]["code"], "bad-cue-spec")
        self.assertEqual(report.built, ["P1", "P3"])

        p1 = self.ws / "out" / "tracks" / "P1.wav"
        p3 = self.ws / "out" / "tracks" / "P3.wav"
        p2 = self.ws / "out" / "tracks" / "P2.wav"
        self.assertTrue(p1.is_file() and p3.is_file())
        self.assertFalse(p2.exists())  # 失败条不留成品
        self.assertEqual(list((self.ws / "out" / "tracks").glob("*.part")), [])

        state = json.loads((self.ws / "out" / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["items"]["P1"]["status"], "validated")
        self.assertEqual(state["items"]["P3"]["status"], "validated")
        self.assertEqual(state["items"]["P2"]["status"], "failed")
        m = self.manifest()
        self.assertEqual(m["P1"]["status"], "validated")
        self.assertEqual(m["P2"]["status"], "failed")
        self.assertIn("missing_cue.wav", m["P2"]["error"])
        sha1, sha3 = builder.sha256_file(p1), builder.sha256_file(p3)

        # 补齐缺失的提示音文件（表格/配置/视频均不变 → 签名不变）
        fixtures.make_cue_clip_wav(self.ws / "missing_cue.wav")
        report2 = builder.run_build(cfg, retry_failed=True, log=quiet)
        self.assertTrue(report2.ok, report2.failed)
        self.assertEqual(report2.built, ["P2"])
        self.assertTrue(p2.is_file())
        # 已通过校验的结果原样保留
        self.assertEqual(builder.sha256_file(p1), sha1)
        self.assertEqual(builder.sha256_file(p3), sha3)

        # 普通续跑：三条都命中已校验缓存，不重建
        report3 = builder.run_build(cfg, log=quiet)
        self.assertTrue(report3.ok)
        self.assertEqual(report3.built, [])
        self.assertEqual(set(report3.reused), {"P1", "P2", "P3"})
        self.assertEqual(builder.sha256_file(p1), sha1)
        self.assertEqual(builder.sha256_file(p3), sha3)

        # --only 单独重做 P1：成功且字节确定（确定性构建）
        report4 = builder.run_build(cfg, only=["P1"], log=quiet)
        self.assertTrue(report4.ok, report4.failed)
        self.assertEqual(report4.built, ["P1"])
        self.assertEqual(builder.sha256_file(p1), sha1)

        ok, results = builder.run_verify(cfg, log=quiet)
        self.assertTrue(ok, results)


class TestChannelCompatibility(WorkspaceTestCase):
    EVENTS6 = [
        fixtures.MarkerEvent(1.0, 1000.0, 0.05, channel=0),
        fixtures.MarkerEvent(1.0, 1200.0, 0.05, channel=1),
        fixtures.MarkerEvent(3.0, 1400.0, 0.05, channel=2),
        fixtures.MarkerEvent(3.0, 1600.0, 0.05, channel=4),
    ]
    ROWS = [{"id": "M1", "start": "0.8", "end": "4.0", "pad_before": "0.2",
             "pad_after": "0.2", "cue": "beep"}]

    def test_5_1_downmix_to_stereo_carries_all_channels(self):
        self.make_video(8.0, self.EVENTS6, channels=6, name="video51.mkv")
        cfg = self.write_config(
            self.ROWS, overrides={"video": "video51.mkv", "channels": 2,
                                  "out_dir": "out_st"},
            name="cfg_st.json",
        )
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)
        sr, ch, s = audio.read_wav(self.ws / "out_st" / "tracks" / "M1.wav")
        self.assertEqual((sr, ch), (SR, 2))
        # t=3.0 的中置(1400)/环绕(1600)标记经下混后仍可检出
        pos3 = to_samples(3.0 - 0.6, SR)  # 窗口理想起点 L=0.8-0.2=0.6
        for freq in (1400.0, 1600.0):
            hit, ratio, level = audio.tone_present(
                s, ch, sr, freq, pos3, to_samples(0.05, SR),
                ratio_threshold=1.8, rms_threshold=300)
            self.assertTrue(hit, f"downmix marker {freq} missing ratio={ratio} level={level}")
        # t=1.0 左声道 1000 标记
        pos1 = to_samples(1.0 - 0.6, SR)
        hit, *_ = audio.tone_present(s, ch, sr, 1000.0, pos1, to_samples(0.05, SR),
                                     ratio_threshold=2.0, rms_threshold=300)
        self.assertTrue(hit)

    def test_source_channel_passthrough_cue_on_every_channel(self):
        self.make_video(8.0, self.EVENTS6, channels=6, name="video51.mkv")
        cfg = self.write_config(
            self.ROWS, overrides={"video": "video51.mkv", "channels": "source",
                                  "out_dir": "out6"},
            name="cfg_6.json",
        )
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)
        sr, ch, s = audio.read_wav(self.ws / "out6" / "tracks" / "M1.wav")
        self.assertEqual(ch, 6)
        self.assertEqual(len(s) // ch, to_samples(4.2 - 0.6, SR))
        # 提示音（局部 0.2s 起，0.2s）以居中方式混入每个声道
        cue_start, cue_span = to_samples(0.2, SR), to_samples(0.2, SR)
        for c in range(6):
            frame_vals = [s[f * ch + c] for f in range(cue_start, cue_start + cue_span)]
            rms = (sum(v * v for v in frame_vals) / len(frame_vals)) ** 0.5
            self.assertGreater(rms, 4000, f"cue missing on channel {c}: rms={rms}")


class TestCliAndRealContainer(WorkspaceTestCase):
    def test_cli_make_fixtures_plan_build_verify_subprocess(self):
        fx = self.ws / "cli_fx"
        env = os.environ.copy()
        commands = [
            [sys.executable, str(RUN_PY), "make-fixtures", "--dir", str(fx)],
            [sys.executable, str(RUN_PY), "plan", "--config", str(fx / "cuepack.json")],
            [sys.executable, str(RUN_PY), "build", "--config", str(fx / "cuepack.json")],
            [sys.executable, str(RUN_PY), "verify", "--config", str(fx / "cuepack.json")],
        ]
        for cmd in commands:
            proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=240)
            self.assertEqual(
                proc.returncode, 0,
                f"命令失败: {' '.join(cmd)}\nSTDOUT:\n{proc.stdout[-2000:]}\nSTDERR:\n{proc.stderr[-2000:]}",
            )
        self.assertTrue((fx / "out" / "manifest.csv").is_file())
        self.assertTrue((fx / "out" / "plan.json").is_file())
        wavs = list((fx / "out" / "tracks").glob("*.wav"))
        self.assertEqual(len(wavs), 6)
        # 幂等：再 build 一次应全部复用、退出码 0
        proc = subprocess.run(
            [sys.executable, str(RUN_PY), "build", "--config", str(fx / "cuepack.json")],
            capture_output=True, text=True, env=env, timeout=240)
        self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
        self.assertIn("复用已校验 6 条", proc.stdout)

    def test_cli_fatal_missing_video_returns_2(self):
        fx = self.ws / "cli_fx2"
        proc = subprocess.run(
            [sys.executable, str(RUN_PY), "make-fixtures", "--dir", str(fx)],
            capture_output=True, text=True, timeout=240)
        self.assertEqual(proc.returncode, 0, proc.stderr[-1000:])
        rc = cli.main(["build", "--config", str(fx / "cuepack.json"),
                       "--video", str(self.ws / "does_not_exist.mp4")])
        self.assertEqual(rc, 2)

    def test_mp4_aac_container_smoke(self):
        events = [fixtures.MarkerEvent(1.0, 1000.0, 0.05, 0),
                  fixtures.MarkerEvent(3.0, 1400.0, 0.05, 1)]
        mkv, _samples = self.make_video(6.0, events, name="real.mkv")
        mp4 = self.ws / "real.mp4"
        ff = shutil.which("ffmpeg")
        proc = subprocess.run(
            [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(mkv),
             "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "96k", str(mp4)],
            capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr[-800:])
        rows = [{"id": "A1", "start": "0.8", "end": "4.0", "pad_before": "0.3",
                 "pad_after": "0.3", "cue": "beep"}]
        cfg = self.write_config(rows, overrides={"video": "real.mp4", "out_dir": "out_mp4"},
                                 name="cfg_mp4.json")
        report = builder.run_build(cfg, log=quiet)
        self.assertTrue(report.ok, report.failed)
        ok, results = builder.run_verify(cfg, log=quiet)
        self.assertTrue(ok, results)


if __name__ == "__main__":
    unittest.main()
