"""命令行入口：

  python3 -m misreg measure 参考图 抽样图 --out 输出目录 [--dpi 600] ...
  python3 -m misreg synth 输出目录          # 生成可重建错版样图
  python3 -m misreg selftest                # 运行内置验证
"""
import argparse
import sys

from . import colorsep


def _parse_color(spec):
    name, _, rgb = spec.partition("=")
    parts = rgb.split(",")
    if not name or len(parts) != 3:
        raise argparse.ArgumentTypeError(f"颜色参数格式应为 name=r,g,b: {spec}")
    try:
        return name, tuple(int(v) for v in parts)
    except ValueError:
        raise argparse.ArgumentTypeError(f"颜色分量必须是整数: {spec}")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="misreg", description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    m = sub.add_parser("measure", help="测量两张图的套色偏移")
    m.add_argument("ref", help="参考图 PNG")
    m.add_argument("sample", help="抽样图 PNG")
    m.add_argument("--out", required=True, help="输出目录")
    m.add_argument("--dpi", type=float, default=300.0,
                   help="图像实物分辨率，用于换算毫米（默认 300）")
    m.add_argument("--downscale", type=int, default=None,
                   help="检测用降采样倍数（默认按图幅自动）")
    m.add_argument("--search-radius", type=float, default=30.0,
                   help="定位点搜索半径（原图像素，默认 30）")
    m.add_argument("--color-tol", type=float, default=colorsep.DEFAULT_TOL,
                   help="墨色分类 RGB 容差（默认 %(default)s）")
    m.add_argument("--color", action="append", type=_parse_color, default=[],
                   metavar="name=r,g,b",
                   help="自定义墨色原型，可重复；给出后完全替代默认四色")
    m.add_argument("--mag", type=float, default=20.0,
                   help="叠图箭头放大倍数（默认 20）")

    s = sub.add_parser("synth", help="生成可重建的错版验证样图")
    s.add_argument("out", help="输出目录")

    sub.add_parser("selftest", help="运行内置验证（合成样图 + 断言）")

    args = parser.parse_args(argv)

    if args.cmd == "measure":
        from . import measure
        colors = dict(args.color) if args.color else None
        rep = measure.measure(
            args.ref, args.sample, args.out, dpi=args.dpi,
            downscale=args.downscale, search_radius=args.search_radius,
            color_tol=args.color_tol, colors=colors, mag=args.mag)
        print(measure.format_text(rep))
        print(f"报告与图像已写入: {args.out}")
    elif args.cmd == "synth":
        from . import synth
        synth.generate(args.out)
        print(f"样图已生成于: {args.out}（ref.png / sample_*.png / expected.json）")
    elif args.cmd == "selftest":
        import unittest
        suite = unittest.defaultTestLoader.loadTestsFromName("misreg.tests.test_measure")
        result = unittest.TextTestRunner(verbosity=2).run(suite)
        sys.exit(0 if result.wasSuccessful() else 1)


if __name__ == "__main__":
    main()
