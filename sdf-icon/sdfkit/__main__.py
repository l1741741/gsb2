#!/usr/bin/env python3
"""Command-line interface for the SDF icon converter.

Examples
--------
Convert an artist PNG into a distance texture::

    python3 -m sdfkit convert art/icon.png out/icon_sdf.png \
        --threshold 0.5 --range 16

Generate the repository samples and previews::

    python3 -m sdfkit samples --out samples
    python3 -m sdfkit preview samples/ring.png preview.png --zoom 8 --stroke 3

Inspect the generated texture::

    python3 -m sdfkit inspect out/icon_sdf.png
"""

import argparse
import json
import os
import sys

from .pngcodec import decode_png, save_png, PNGError
from .sdf import SDFError, build_sdf, mask_png, field_png
from .preview import PreviewError, PreviewSettings, render_preview
from . import samples as sample_mod


def _build(image, args):
    padding = None
    if args.padding:
        parts = [p.strip() for p in args.padding.split(",")]
        if len(parts) != 4:
            raise SDFError("--padding must be four comma-separated integers")
        padding = tuple(int(p) for p in parts)
    return build_sdf(image, threshold=args.threshold,
                     distance_range=args.range, padding=padding,
                     supersample=getattr(args, "supersample", None))


def _icon_summary(icon):
    return {
        "canvas": [icon.width, icon.height],
        "source": [icon.src_width, icon.src_height],
        "offset": [icon.offset_x, icon.offset_y],
        "padding": icon.meta.get("padding"),
        "auto_padding": icon.meta.get("auto_padding"),
        "padding_ok": icon.meta.get("padding_ok"),
        "status": icon.meta.get("status"),
        "pieces": icon.meta.get("piece_count"),
        "holes": icon.meta.get("hole_count"),
        "range": icon.distance_range,
        "threshold": icon.threshold,
        "saturated_inner_pixels": icon.meta.get("saturated_inner_pixels"),
        "saturated_outer_pixels": icon.meta.get("saturated_outer_pixels"),
    }


def cmd_convert(args):
    src, _ = _load_or_make(args.input)
    try:
        icon = _build(src, args)
    except SDFError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2
    save_png(field_png(icon), args.output)
    manifest = _icon_summary(icon)
    # Keep the encoding contract self-describing.
    manifest.update({
        "format": "grayscale8",
        "inside": "positive distance",
        "outside": "negative distance",
        "outline_byte": 128,
        "distance_units": "source pixels",
    })
    if args.manifest:
        with open(args.manifest, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


def cmd_preview(args):
    src, _ = _load_or_make(args.input)
    icon = _build(src, args)
    settings = PreviewSettings(zoom=args.zoom, fill=args.fill,
                               stroke_width=args.stroke, stroke_color=args.stroke_color,
                               background=args.background, mode=args.mode,
                               label=not args.no_label,
                               source_filter=args.filter)
    board, meta = render_preview(icon, settings)
    save_png(board, args.output)
    if meta["warning"]:
        print("warning: " + meta["warning"], file=sys.stderr)
    print(json.dumps(meta, ensure_ascii=False, indent=2))
    return 0


def cmd_mask(args):
    src, _ = _load_or_make(args.input)
    save_png(mask_png(src, threshold=args.threshold), args.output)
    return 0


def cmd_samples(args):
    out = args.out
    os.makedirs(out, exist_ok=True)
    made = []
    for name in ("ring", "edge_bar", "two_blobs"):
        image = sample_mod.SAMPLES[name]()
        path = os.path.join(out, name + ".png")
        save_png(image, path)
        made.append(path)
    for name in ("empty", "solid"):
        image = sample_mod.SAMPLES[name]()
        path = os.path.join(out, name + ".png")
        save_png(image, path)
        made.append(path)
    print("\n".join(made))
    return 0


SAMPLE_NAMES = ("ring", "edge_bar", "two_blobs", "empty", "solid")


def _load_or_make(path):
    """Load a PNG, or generate a built-in sample by bare name."""
    if not os.path.exists(path) and path in sample_mod.SAMPLES:
        return sample_mod.SAMPLES[path](), path
    if not os.path.exists(path):
        stem = os.path.splitext(os.path.basename(path))[0]
        if stem in sample_mod.SAMPLES:
            return sample_mod.SAMPLES[stem](), stem
    return decode_png(path), os.path.splitext(os.path.basename(path))[0]


def cmd_verify(args):
    from . import verify as verify_mod
    result = verify_mod.run_checks(out_dir=args.out)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


def cmd_serve(args):
    from .server import serve_sample
    return serve_sample(args.input, port=args.port, threshold=args.threshold,
                        distance_range=args.range, supersample=args.supersample)


def cmd_inspect(args):
    icon = None
    if args.input.endswith(".png"):
        # Inspect the encoded texture itself (decode as grayscale values).
        from .pngcodec import decode_png as dec
        tex = dec(args.input)
        values = [p[0] for p in (tex.pixels[i * 4:i * 4 + 4] for i in range(tex.width * tex.height))]
        print(json.dumps({
            "canvas": [tex.width, tex.height],
            "min": min(values), "max": max(values),
            "outline_hits": sum(1 for v in values if 126 <= v <= 129),
            "zero_pixels": sum(1 for v in values if v == 0),
            "max_pixels": sum(1 for v in values if v == 255),
        }, ensure_ascii=False, indent=2))
    return 0


def build_parser():
    p = argparse.ArgumentParser(prog="sdfkit",
                                description="Monochrome icon -> signed distance texture + preview")
    sub = p.add_subparsers(dest="command", required=True)

    def common(sp):
        sp.add_argument("input", help="source PNG (or a built-in sample name)")
        sp.add_argument("--threshold", type=float, default=0.5,
                        help="alpha coverage cut defining the inside (0..1 or 0..255)")
        sp.add_argument("--range", type=int, default=16,
                        help="max represented distance, in source pixels")
        sp.add_argument("--padding", default=None,
                        help="explicit L,T,R,B canvas margins (default: derived from --range)")
        sp.add_argument("--supersample", type=int, default=None,
                        help="override coverage oversampling factor (1..8)")

    c = sub.add_parser("convert", help="write the encoded distance texture (grayscale PNG)")
    common(c)
    c.add_argument("output", help="output texture PNG")
    c.add_argument("--manifest", default=None, help="optional JSON sidecar path")
    c.set_defaults(func=cmd_convert)

    v = sub.add_parser("preview", help="write a comparison preview PNG")
    common(v)
    v.add_argument("output", help="output preview PNG")
    v.add_argument("--zoom", type=float, default=8.0)
    v.add_argument("--fill", default="#ffffff")
    v.add_argument("--stroke", type=float, default=0.0,
                   help="centred stroke width in preview pixels")
    v.add_argument("--stroke-color", default="#202020")
    v.add_argument("--background", default="#1c2028")
    v.add_argument("--mode", choices=["both", "sdf", "source"], default="both")
    v.add_argument("--filter", choices=["bilinear", "nearest"], default="bilinear",
                   help="how the original panel is magnified")
    v.add_argument("--no-label", action="store_true")
    v.set_defaults(func=cmd_preview)

    m = sub.add_parser("mask", help="write a coverage-mask preview PNG")
    m.add_argument("input")
    m.add_argument("output")
    m.add_argument("--threshold", type=float, default=0.5)
    m.set_defaults(func=cmd_mask)

    s = sub.add_parser("samples", help="write the built-in sample PNGs")
    s.add_argument("--out", default="samples")
    s.set_defaults(func=cmd_samples)

    t = sub.add_parser("verify", help="run the repository self-check suite")
    t.add_argument("--out", default=None, help="directory for verification artefacts")
    t.set_defaults(func=cmd_verify)

    srv = sub.add_parser("serve", help="serve an interactive local preview")
    srv.add_argument("input", help="source PNG (or a built-in sample name)")
    srv.add_argument("--port", type=int, default=8765)
    srv.add_argument("--threshold", type=float, default=0.5)
    srv.add_argument("--range", type=int, default=16)
    srv.add_argument("--supersample", type=int, default=None)
    srv.set_defaults(func=cmd_serve)

    i = sub.add_parser("inspect", help="summarise an encoded texture PNG")
    i.add_argument("input")
    i.set_defaults(func=cmd_inspect)
    return p


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (PNGError, SDFError, PreviewError, OSError, ValueError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
