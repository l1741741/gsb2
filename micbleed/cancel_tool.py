#!/usr/bin/env python3
"""Cancel microphone bleed between two mono recordings, offline.

Example::

    python3 -m micbleed.cancel_tool \\
        --a take1_micA.wav --b take1_micB.wav \\
        --a-solo 7200 31200 --b-solo 43200 67200 \\
        --out-a take1_A_processed.wav --out-b take1_B_processed.wav \\
        --report take1_report.txt

``--make-sample DIR`` writes a complete sample set with two recorded
microphones, clean references, both processed outputs and a report measuring
each output against its reference.  The generated set is listed in
``DIR/index.txt``.

The tool never modifies its inputs.  Run ``--help`` for every option.
"""

import argparse
import os
import sys

from . import config, measure, pipeline, synth, wavio


def build_parser():
    parser = argparse.ArgumentParser(
        prog="micbleed.cancel_tool",
        description="Remove microphone bleed between two mono PCM WAV files.")
    parser.add_argument("--a", metavar="FILE", help="first microphone file")
    parser.add_argument("--b", metavar="FILE", help="second microphone file")
    parser.add_argument("--a-solo", metavar=("START", "STOP"), nargs=2,
                        type=int,
                        help="sample range [START, STOP) where only A plays")
    parser.add_argument("--b-solo", metavar=("START", "STOP"), nargs=2,
                        type=int,
                        help="sample range [START, STOP) where only B plays")
    parser.add_argument("--a-label", default=None,
                        help="label printed for the first file (default A)")
    parser.add_argument("--b-label", default=None,
                        help="label printed for the second file (default B)")
    parser.add_argument("--config", metavar="FILE",
                        help="text file with the same settings")
    parser.add_argument("--out-a", metavar="FILE",
                        help="processed first file (default A_processed.wav)")
    parser.add_argument("--out-b", metavar="FILE",
                        help="processed second file (default B_processed.wav)")
    parser.add_argument("--report", metavar="FILE",
                        help="write the report here instead of stdout")
    parser.add_argument("--make-sample", metavar="DIR",
                        help="write a complete sample set to DIR and stop")
    parser.add_argument("--seed", type=int, default=20261205,
                        help="sample generator seed")
    parser.add_argument("--check-clean", metavar="DIR",
                        help="measure the outputs against the clean "
                             "references in DIR")
    return parser


def fail(message):
    print("error: %s" % message, file=sys.stderr)
    return 2


def gather(arguments):
    """Merge config-file and command-line settings; the command line wins."""
    values = {}
    if arguments.config:
        try:
            with open(arguments.config, "r", encoding="utf-8") as handle:
                values.update(config.parse(handle.read()))
        except OSError as error:
            raise config.ConfigError(
                "cannot read config %s: %s" % (arguments.config, error))
    if arguments.a:
        values["a_file"] = arguments.a
    if arguments.b:
        values["b_file"] = arguments.b
    if arguments.a_solo:
        values["a_solo"] = "%d %d" % tuple(arguments.a_solo)
    if arguments.b_solo:
        values["b_solo"] = "%d %d" % tuple(arguments.b_solo)
    if arguments.a_label:
        values["a_label"] = arguments.a_label
    if arguments.b_label:
        values["b_label"] = arguments.b_label
    values.setdefault("a_label", "A")
    values.setdefault("b_label", "B")
    return values


def report_text(run, measurements=None, spec=None, samples=None):
    lines = []
    if spec is not None:
        lines.append("generated sample set")
        lines.append(spec.describe())
        lines.append("")
    lines.append(run.describe())
    if measurements:
        lines.append("")
        for item in measurements:
            lines.append(measure.format_measure(item))
    if spec is not None and samples is not None:
        lines.append("")
        lines.append("sample positions (each phrase's start and the alignment "
                     "of the processed file against its recording)")
        for label in ("A", "B"):
            clean = spec.clean[label].samples
            lines.append("%s:" % label)
            lines.extend(measure.check_positions(
                clean, samples["recorded"][label],
                samples["processed"][label], sample_spans(spec),
                spec.onset_threshold))
    lines.append("")
    lines.append("Listen before deciding: compare each processed file with "
                 "the original recording, not only the two processed files "
                 "with each other.")
    for label in run.labels:
        output = run.output_paths.get(label)
        if output:
            lines.append("  %s processed: %s" % (label, output))
    return "\n".join(lines) + "\n"


INDEX_TEXT = """\
Sample set produced by micbleed.cancel_tool

A_mic.wav       microphone A as recorded: A's player plus leak from B
B_mic.wav       microphone B as recorded: B's player plus leak from A
A_clean.wav     clean reference for A: only A's player, no leak, no noise
B_clean.wav     clean reference for B: only B's player, no leak, no noise
A_processed.wav microphone A after the tool removed the leak
B_processed.wav microphone B after the tool removed the leak
sample_report.txt  measurements of each processed file against its reference

The two recorded files have different lengths, on purpose.  Each processed
file keeps its own input's length.

Regions (half-open sample ranges from each file's start):

%s

Every leak direction was applied with its own signed delay (samples; the
processed copy arrives that many samples later than the source copy) and its
own gain and polarity.  The report lists the values actually used and the
calibration range each estimate came from.

Listen with:

    afplay A_mic.wav
    afplay A_processed.wav
    afplay B_mic.wav
    afplay B_processed.wav

On macOS, QuickTime Player or any DAW can A/B the same regions.
"""


def sample_spans(spec):
    return [("A alone", spec.cal_a[0], spec.cal_a[1]),
            ("B alone", spec.cal_b[0], spec.cal_b[1]),
            ("simultaneous", spec.sim[0], spec.sim[1])]


def run_sample(arguments):
    directory = arguments.make_sample
    try:
        spec = synth.generate(directory, seed=arguments.seed)
    except (OSError, wavio.WavError) as error:
        return fail("cannot write sample set: %s" % error)
    try:
        run = pipeline.process_pair(
            spec.paths["A"], spec.paths["B"], spec.cal_a, spec.cal_b,
            spec.paths["A_out"], spec.paths["B_out"], "A", "B",
            allow_existing=True)
    except pipeline.PairError as error:
        return fail(str(error))
    measurements = listen_and_measure(run, spec)
    samples = {
        "recorded": {
            "A": wavio.read_wav(spec.paths["A"]).channel(0),
            "B": wavio.read_wav(spec.paths["B"]).channel(0),
        },
        "processed": {"A": run.outputs["A"], "B": run.outputs["B"]},
    }
    text = report_text(run, measurements, spec, samples)
    try:
        with open(os.path.join(directory, "sample_report.txt"), "w",
                 encoding="utf-8") as handle:
            handle.write(text)
        with open(os.path.join(directory, "index.txt"), "w",
                  encoding="utf-8") as handle:
            handle.write(INDEX_TEXT % _region_lines(spec))
    except OSError as error:
        return fail("cannot write sample set index: %s" % error)
    if not arguments.report:
        print(text, end="")
        print("Report: %s" % os.path.join(directory, "sample_report.txt"))
    else:
        try:
            with open(arguments.report, "w", encoding="utf-8") as handle:
                handle.write(text)
        except OSError as error:
            return fail("cannot write report: %s" % error)
    return 0


def _region_lines(spec):
    lines = []
    for name, start, stop in sample_spans(spec):
        lines.append("  %-15s [%d, %d)" % (name, start, stop))
    return "\n".join(lines)


def listen_and_measure(run, spec):
    """Measure both outputs, which are already in memory on the run."""
    spans = sample_spans(spec)
    mic_a = wavio.read_wav(spec.paths["A"]).channel(0)
    mic_b = wavio.read_wav(spec.paths["B"]).channel(0)
    full_scale = float(1 << (spec.bits - 1))
    return measure.measure_run(
        mic_a, mic_b, spec.clean["A"].samples, spec.clean["B"].samples,
        run.outputs["A"], run.outputs["B"], spans, "A", "B", full_scale)


def main(argv=None):
    parser = build_parser()
    arguments = parser.parse_args(argv)
    if arguments.make_sample:
        return run_sample(arguments)
    try:
        values = gather(arguments)
        if "a_file" not in values or "b_file" not in values:
            raise config.ConfigError(
                "both --a and --b are required (or use --make-sample DIR)")
        if "a_solo" not in values or "b_solo" not in values:
            raise config.ConfigError(
                "both --a-solo and --b-solo are required")
        seg_a = config.read_range(values["a_solo"], "a_solo")
        seg_b = config.read_range(values["b_solo"], "b_solo")
    except config.ConfigError as error:
        return fail(str(error))
    out_a = arguments.out_a or "A_processed.wav"
    out_b = arguments.out_b or "B_processed.wav"
    try:
        run = pipeline.process_pair(
            values["a_file"], values["b_file"], seg_a, seg_b, out_a, out_b,
            values["a_label"], values["b_label"])
    except pipeline.PairError as error:
        return fail(str(error))
    measurements = None
    if arguments.check_clean:
        try:
            measurements = check_clean(arguments.check_clean, run, values)
        except (measure.MeasurementError, wavio.WavError, OSError, IndexError) \
                as error:
            return fail(str(error))
    text = report_text(run, measurements)
    if arguments.report:
        try:
            with open(arguments.report, "w", encoding="utf-8") as handle:
                handle.write(text)
        except OSError as error:
            return fail("cannot write report %s: %s"
                        % (arguments.report, error))
    else:
        print(text, end="")
    return 0


def check_clean(directory, run, values):
    """Compare both outputs with the clean references found in ``directory``."""
    label_a = values["a_label"]
    label_b = values["b_label"]
    clean_a = measure.read_mono(os.path.join(directory, "A_clean.wav"))
    clean_b = measure.read_mono(os.path.join(directory, "B_clean.wav"))
    mic_a = measure.read_mono(os.path.join(directory, "A_mic.wav"))
    mic_b = measure.read_mono(os.path.join(directory, "B_mic.wav"))
    # The sample set is written at 16 bits, so that is the full scale for
    # the dBFS figures here too.
    return measure.measure_run(
        mic_a, mic_b, clean_a, clean_b,
        run.outputs[label_a], run.outputs[label_b],
        [("whole file", 0, 10 ** 9)], label_a, label_b, 32768.0)


if __name__ == "__main__":
    sys.exit(main())
