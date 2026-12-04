"""命令行入口的子进程冒烟与退出码测试。"""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


class CliTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        # 用生成器在临时目录造一个源 + 清单
        sys.path.insert(0, str(REPO_ROOT))
        from wavcut.samplegen import standard_fixture_specs, write_fixture

        spec = next(s for s in standard_fixture_specs() if s.filename == "field_16mono_8k.wav")
        self.src = write_fixture(spec, self.tmp)
        self.manifest = self.tmp / "cli_manifest.csv"
        self.manifest.write_text(
            "name,source,start,end,margin_before\n"
            "cli_seg,field_16mono_8k.wav,0,0.5s,0.1s\n",
            encoding="utf-8",
        )
        # 清单里 source 用的是文件名；把样本以该名字放到清单同目录
        self.sample_copy = self.tmp / "field_16mono_8k.wav"
        self.sample_copy.write_bytes(self.src.read_bytes())
        self.out = self.tmp / "cli_out"

    def tearDown(self):
        self._td.cleanup()

    def _run(self, *args):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
        return subprocess.run(
            [sys.executable, "-m", "wavcut", str(self.manifest),
             "--outdir", str(self.out), *args],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=120,
        )

    def test_cli_success_and_report(self):
        proc = self._run()
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)
        self.assertIn("完成：共 1 段", proc.stdout)
        wav = self.out / "cli_seg.wav"
        self.assertTrue(wav.exists())
        self.assertTrue((self.out / "segments_report.json").exists())
        self.assertTrue((self.out / "segments_report.csv").exists())

    def test_cli_default_source_flag(self):
        manifest = self.tmp / "no_source_column.csv"
        manifest.write_text(
            "name,start,end\ncli_default,0,0.5s\n",
            encoding="utf-8",
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
        out = self.tmp / "default_out"
        proc = subprocess.run(
            [sys.executable, "-m", "wavcut", str(manifest),
             "--outdir", str(out), "--source", str(self.sample_copy)],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)
        self.assertTrue((out / "cli_default.wav").exists())

    def test_cli_refuses_existing_then_overwrite(self):
        first = self._run()
        self.assertEqual(first.returncode, 0, msg=first.stderr)
        second = self._run()
        self.assertNotEqual(second.returncode, 0)
        self.assertIn("已存在", second.stderr)
        # 加 --overwrite 后成功
        third = self._run("--overwrite")
        self.assertEqual(third.returncode, 0, msg=third.stderr + third.stdout)

    def test_cli_bad_manifest_exit_code(self):
        bad = self.tmp / "bad.csv"
        bad.write_text(
            "name,source,start,end\n"
            "x,field_16mono_8k.wav,999999,1000000\n",
            encoding="utf-8",
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT)
        proc = subprocess.run(
            [sys.executable, "-m", "wavcut", str(bad), "--outdir", str(self.tmp / "bad_out")],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("校验失败", proc.stderr)

    def test_cli_help(self):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT)
        proc = subprocess.run(
            [sys.executable, "-m", "wavcut", "--help"],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("--overwrite", proc.stdout)


if __name__ == "__main__":
    unittest.main()
