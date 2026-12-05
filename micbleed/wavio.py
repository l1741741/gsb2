"""Minimal, dependency-free WAV reading and writing.

Inputs are mono integer PCM files (8, 16, 24 or 32 bit), either plain
``WAVE_FORMAT_PCM`` or ``WAVE_FORMAT_EXTENSIBLE`` with a PCM sub-format.
Samples are returned as exact native integers plus their container bit depth;
no rescaling happens here.  IEEE-float and compressed formats are rejected
with a plain-language error because they cannot be lifted onto an exact
fixed-point grid without a conversion decision.
"""

import struct

PCM = 1
EXTENSIBLE = 0xFFFE


class WavError(Exception):
    pass


class Wav:
    __slots__ = ("channels", "rate", "bits", "frames", "path", "_data")

    def __init__(self, channels_data, rate, bits, path=""):
        self.channels = len(channels_data)
        self.rate = rate
        self.bits = bits
        self.frames = len(channels_data[0]) if channels_data else 0
        self.path = path
        self._data = channels_data

    def channel(self, index=0):
        return list(self._data[index])

    def __repr__(self):
        return "Wav(%r, %d ch, %d Hz, %d bits, %d frames)" % (
            self.path, self.channels, self.rate, self.bits, self.frames)


def _parse_fmt(chunk, path):
    if len(chunk) < 16:
        raise WavError("%s: fmt chunk is truncated" % path)
    tag, channels, rate, _byte_rate, block_align, bits = struct.unpack(
        "<HHIIHH", chunk[:16])
    if tag == EXTENSIBLE:
        if len(chunk) < 40:
            raise WavError("%s: extensible fmt chunk is truncated" % path)
        sub_tag = struct.unpack("<H", chunk[24:26])[0]
        if sub_tag != PCM:
            raise WavError(
                "%s: extensible sub-format 0x%04X is not integer PCM"
                % (path, sub_tag))
        tag = PCM
    elif tag == 3:
        raise WavError(
            "%s: IEEE-float WAV is not supported; supply integer PCM"
            % path)
    elif tag != PCM:
        raise WavError(
            "%s: format tag 0x%04X is not integer PCM" % (path, tag))
    if channels < 1:
        raise WavError("%s: WAV declares no channels" % path)
    if bits not in (8, 16, 24, 32):
        raise WavError(
            "%s: unsupported PCM bit depth %d (expected 8, 16, 24 or 32)"
            % (path, bits))
    width = bits // 8
    if block_align != channels * width:
        raise WavError("%s: block alignment does not match channel count"
                       % path)
    return channels, rate, bits, width


def read_wav(path, mono=True):
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError as error:
        raise WavError("cannot read %s: %s" % (path, error))
    if len(data) < 12:
        raise WavError("%s: not a WAV file (too short)" % path)
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise WavError("%s: not a little-endian RIFF/WAVE file" % path)
    position = 12
    fmt = None
    payload = None
    while position + 8 <= len(data):
        chunk_id = data[position:position + 4]
        size = struct.unpack("<I", data[position + 4:position + 8])[0]
        start = position + 8
        stop = start + size
        if stop > len(data):
            raise WavError("%s: chunk %r is truncated" % (path, chunk_id))
        if chunk_id == b"fmt " and fmt is None:
            fmt = data[start:stop]
        elif chunk_id == b"data" and payload is None:
            payload = data[start:stop]
        position = stop + (size & 1)
    if fmt is None:
        raise WavError("%s: no fmt chunk" % path)
    if payload is None:
        raise WavError("%s: no data chunk" % path)
    channels, rate, bits, width = _parse_fmt(fmt, path)
    if mono and channels != 1:
        raise WavError("%s: has %d channels; mono WAV files are required"
                       % (path, channels))
    frame_bytes = channels * width
    if frame_bytes and len(payload) % frame_bytes:
        raise WavError("%s: data is not a whole number of frames" % path)
    frames = len(payload) // frame_bytes if frame_bytes else 0
    data_channels = [[] for _ in range(channels)]

    if bits == 8:
        for frame in range(frames):
            base = frame * frame_bytes
            for channel in range(channels):
                data_channels[channel].append(
                    payload[base + channel] - 128)
    elif bits == 16:
        unpack = struct.unpack_from
        for frame in range(frames):
            base = frame * frame_bytes
            for channel in range(channels):
                data_channels[channel].append(
                    unpack("<h", payload, base + 2 * channel)[0])
    elif bits == 24:
        for frame in range(frames):
            base = frame * frame_bytes
            for channel in range(channels):
                offset = base + 3 * channel
                value = int.from_bytes(payload[offset:offset + 3], "little")
                if value & 0x800000:
                    value -= 0x1000000
                data_channels[channel].append(value)
    else:
        unpack = struct.unpack_from
        for frame in range(frames):
            base = frame * frame_bytes
            for channel in range(channels):
                data_channels[channel].append(
                    unpack("<i", payload, base + 4 * channel)[0])
    return Wav(data_channels, rate, bits, path)


def _pack_samples(frames_data, bits, channels):
    out = bytearray()
    append = out.extend
    if bits == 8:
        for frame in frames_data:
            for channel in range(channels):
                append(bytes((frame[channel] + 128,)))
    elif bits == 16:
        pack = struct.pack
        for frame in frames_data:
            for channel in range(channels):
                append(pack("<h", frame[channel]))
    elif bits == 24:
        pack = struct.pack
        for frame in frames_data:
            for channel in range(channels):
                value = frame[channel]
                if not -0x800000 <= value <= 0x7FFFFF:
                    raise WavError("sample out of 24-bit range on write")
                append(pack("<i", value)[:3])
    else:
        pack = struct.pack
        for frame in frames_data:
            for channel in range(channels):
                value = frame[channel]
                if not -0x80000000 <= value <= 0x7FFFFFFF:
                    raise WavError("sample out of 32-bit range on write")
                append(pack("<i", value))
    return bytes(out)


def write_wav(path, channels_data, rate, bits):
    """Write integer PCM; ``channels_data`` is one sample list per channel."""
    if bits not in (8, 16, 24, 32):
        raise WavError("unsupported output bit depth %d" % bits)
    channels = len(channels_data)
    if channels not in (1, 2):
        raise WavError("writer supports mono or stereo output")
    frames = len(channels_data[0])
    for channel in channels_data:
        if len(channel) != frames:
            raise WavError("channel lengths differ")
    frames_data = list(zip(*channels_data)) if frames else []
    body = _pack_samples(frames_data, bits, channels)
    width = bits // 8
    block_align = channels * width
    fmt = struct.pack("<HHIIHH", PCM, channels, rate, rate * block_align,
                      block_align, bits)
    payload = b"".join((
        b"fmt ", struct.pack("<I", len(fmt)), fmt,
        b"data", struct.pack("<I", len(body)), body,
    ))
    header = b"RIFF" + struct.pack("<I", len(payload) + 4) + b"WAVE"
    with open(path, "wb") as handle:
        handle.write(header + payload)
