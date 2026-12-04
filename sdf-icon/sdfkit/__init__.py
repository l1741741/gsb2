"""Distance-field icon converter and preview tool.

Pure-Python, no third-party packages.  See ``README.md`` for usage.
"""

from .pngcodec import Image, PNGError, decode_png, encode_png, save_png
from .sdf import SDFError, IconSDF, build_sdf, encode_value, decode_value, mask_png, field_png
from .preview import PreviewError, PreviewSettings, render_preview, supported_ranges

__all__ = [
    "Image", "PNGError", "decode_png", "encode_png", "save_png",
    "SDFError", "IconSDF", "build_sdf", "encode_value", "decode_value",
    "mask_png", "field_png",
    "PreviewError", "PreviewSettings", "render_preview", "supported_ranges",
]

__version__ = "1.0.0"
