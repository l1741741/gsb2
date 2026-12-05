"""Input validation shared by the CLI and the pipeline."""

import os


class InputError(Exception):
    pass


def read_range(text_or_pair, key):
    if isinstance(text_or_pair, str):
        parts = text_or_pair.split()
        if len(parts) != 2:
            raise InputError(
                "%r must be two sample numbers 'start stop', got %r"
                % (key, text_or_pair))
        try:
            start, stop = int(parts[0]), int(parts[1])
        except ValueError:
            raise InputError("%r must contain integers, got %r"
                             % (key, text_or_pair))
    else:
        start, stop = text_or_pair
    if start < 0 or stop <= start:
        raise InputError(
            "%s must satisfy 0 <= start < stop, got [%d, %d)"
            % (key, start, stop))
    return int(start), int(stop)


def check_outputs(inputs, outputs, allow_existing=False):
    """Never overwrite an input; refuse an existing output unless allowed."""
    real_inputs = {os.path.realpath(path) for path in inputs if path}
    for key, path in outputs.items():
        if not path:
            continue
        real = os.path.realpath(path)
        if real in real_inputs:
            raise InputError(
                "%s would overwrite an input file: %s" % (key, path))
        if os.path.exists(real) and not allow_existing:
            raise InputError(
                "%s already exists: %s (choose another name or delete it "
                "first)" % (key, path))
