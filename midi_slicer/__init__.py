"""midi_slicer: 本地 MIDI 练习轨分段工具 (纯标准库)。

公开 API:
    from midi_slicer.engine import SegmentSpec, run_cut, analyze_file
    report = run_cut("input.mid", [SegmentSpec("seg1", 480, 2400)], "out/")
"""

from .engine import (
    Diagnostic,
    SegmentSpec,
    analyze_bytes,
    analyze_file,
    cut_segment,
    run_cut,
)
from .midi import MidiError, MidiParseError, UnsupportedTimingError, load_midi

__version__ = "1.0.0"

__all__ = [
    "SegmentSpec",
    "Diagnostic",
    "run_cut",
    "analyze_file",
    "analyze_bytes",
    "cut_segment",
    "load_midi",
    "MidiError",
    "MidiParseError",
    "UnsupportedTimingError",
    "__version__",
]
