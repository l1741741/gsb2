"""Offline multi-language audio delivery checks for teaching-video masters.

The package reads a clip manifest, resolves one source audio stream per
requested output language/role, assembles an exact-length timeline, muxes the
result, and reads the deliverable back to verify track languages, titles and
default/optional flags.
"""

__version__ = "1.0.0"
