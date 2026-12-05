"""Read/write the calibration ranges and labels from a small text file.

The editor keeps everything in one text file so a session can be repeated
without retyping sample numbers:

    rate = 48000
    a_file = A_mic.wav
    b_file = B_mic.wav
    a_label = A
    b_label = B
    a_solo = 7200 31200
    b_solo = 43200 67200

Lines starting with ``#`` are comments.  Ranges are half-open sample ranges
``[start, stop)`` measured from the start of the file.  Unknown keys are an
error, so a typo cannot silently change the ranges.
"""

KNOWN_KEYS = ("rate", "a_file", "b_file", "a_label", "b_label",
              "a_solo", "b_solo")


class ConfigError(Exception):
    pass


def parse(text):
    values = {}
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if "=" not in line:
            raise ConfigError(
            "line %d: expected 'key = value', got %r" % (number, raw))
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if key not in KNOWN_KEYS:
            raise ConfigError("line %d: unknown key %r" % (number, key))
        if key in values:
            raise ConfigError("line %d: key %r appears twice" % (number, key))
        values[key] = value
    return values


def read_range(value, key):
    parts = value.split()
    if len(parts) != 2:
        raise ConfigError(
            "%r must be two sample numbers 'start stop', got %r"
            % (key, value))
    try:
        start, stop = int(parts[0]), int(parts[1])
    except ValueError:
        raise ConfigError("%r must contain integers, got %r"
                          % (key, value))
    if start < 0 or stop <= start:
        raise ConfigError("%r must satisfy 0 <= start < stop, got %r"
                          % (key, value))
    return start, stop
