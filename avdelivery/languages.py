"""Language tag normalisation for cinema/teaching deliverables.

Masters in the wild mix ISO 639-1 (``zh``), ISO 639-2/B (``chi``), ISO 639-2/T
(``zho``) and BCP-47 (``zh-CN``).  The matcher reduces all of them to a base
language plus optional region so a manifest can ask for ``zh-CN`` and still
find a track tagged ``zho``.

Two tracks only match when the base languages agree *and* their regions are
compatible.  ``zh-TW`` therefore does not silently satisfy a ``zh-CN`` target;
it is reported as a different-language candidate and needs an explicit
selection.  A tag that is absent, empty, ``und``, ``unknown`` or ``mul`` is
unlabelled and is never picked automatically.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# ISO 639-2/T : (ISO 639-1, ISO 639-2/B aliases)
_LANGUAGE_TABLE: dict[str, tuple[str, tuple[str, ...]]] = {
    "zho": ("zh", ("chi",)),
    "eng": ("en", ()),
    "jpn": ("ja", ()),
    "kor": ("ko", ()),
    "fra": ("fr", ("fre",)),
    "deu": ("de", ("ger",)),
    "spa": ("es", ()),
    "por": ("pt", ()),
    "rus": ("ru", ()),
    "ita": ("it", ()),
    "ara": ("ar", ()),
    "hin": ("hi", ()),
    "tha": ("th", ()),
    "vie": ("vi", ()),
    "ind": ("id", ()),
    "msa": ("ms", ("may",)),
    "tur": ("tr", ()),
    "nld": ("nl", ("dut",)),
    "pol": ("pl", ()),
    "swe": ("sv", ()),
    "dan": ("da", ()),
    "fin": ("fi", ()),
    "nor": ("no", ()),
    "nob": ("nb", ()),
    "nno": ("nn", ()),
    "ces": ("cs", ("cze",)),
    "ell": ("el", ("gre",)),
    "heb": ("he", ()),
    "ukr": ("uk", ()),
    "fas": ("fa", ("per",)),
    "urd": ("ur", ()),
    "ben": ("bn", ()),
    "tam": ("ta", ()),
    "tel": ("te", ()),
    "mar": ("mr", ()),
    "guj": ("gu", ()),
    "kan": ("kn", ()),
    "mal": ("ml", ()),
    "pan": ("pa", ()),
    "mya": ("my", ("bur",)),
    "khm": ("km", ()),
    "lao": ("lo", ()),
    "bod": ("bo", ("tib",)),
    "uig": ("ug", ()),
    "kaz": ("kk", ()),
    "aze": ("az", ()),
    "hye": ("hy", ("arm",)),
    "kat": ("ka", ("geo",)),
    "ron": ("ro", ("rum",)),
    "hun": ("hu", ()),
    "bul": ("bg", ()),
    "hrv": ("hr", ()),
    "srp": ("sr", ()),
    "slk": ("sk", ("slo",)),
    "slv": ("sl", ()),
    "est": ("et", ()),
    "lav": ("lv", ()),
    "lit": ("lt", ()),
    "isl": ("is", ("ice",)),
    "gle": ("ga", ()),
    "cym": ("cy", ("wel",)),
    "eus": ("eu", ("baq",)),
    "cat": ("ca", ()),
    "glg": ("gl", ()),
    "afr": ("af", ()),
    "swa": ("sw", ()),
    "fil": ("tl", ()),
    "tgl": ("tl", ()),
    "zul": ("zu", ()),
    "amh": ("am", ()),
    "yor": ("yo", ()),
    "ibo": ("ig", ()),
    "hau": ("ha", ()),
    "som": ("so", ()),
    "nep": ("ne", ()),
    "sin": ("si", ()),
    "asm": ("as", ()),
    "ori": ("or", ()),
    "san": ("sa", ()),
    "lat": ("la", ()),
    "epo": ("eo", ()),
}

# Reverse lookup: ISO 639-1 / 639-2/B / 639-2/T -> ISO 639-2/T.
_ALIAS_TO_T: dict[str, str] = {}
for _t_code, (_one, _aliases) in _LANGUAGE_TABLE.items():
    _ALIAS_TO_T[_t_code] = _t_code
    _ALIAS_TO_T[_one] = _t_code
    for _alias in _aliases:
        _ALIAS_TO_T[_alias] = _t_code

UNLABELLED = {"", "und", "unknown", "mul", "zxx", "none", "n/a", "na"}

_TAG_RE = re.compile(r"^([A-Za-z]{2,3})(?:[-_]([A-Za-z0-9]{2,8}))*$")


@dataclass(frozen=True)
class Language:
    """Normalised language identity."""

    base: str            # ISO 639-1 (or the raw code if unknown)
    region: str | None   # upper-case region/subtag, if present
    tag_t: str           # ISO 639-2/T three-letter code
    raw: str             # original metadata value

    def __str__(self) -> str:  # pragma: no cover - convenience only
        return self.raw


def normalize_language(tag: object) -> Language | None:
    """Return a :class:`Language`, or ``None`` for unlabelled/unknown tags."""
    if tag is None:
        return None
    raw = str(tag).strip()
    if raw.lower() in UNLABELLED:
        return None
    match = _TAG_RE.match(raw)
    if not match:
        # Something like "Chinese" or "zh-CN-x-teacher": accept the leading
        # 2-3 letter token, but only if it maps to a known language.
        head = re.split(r"[-_ ]", raw, maxsplit=1)[0].strip().lower()
        if len(head) not in (2, 3):
            return None
        base_token = head
        suffixes: list[str] = []
    else:
        base_token = match.group(1).lower()
        suffixes = [part for part in re.split(r"[-_]", raw)[1:] if part]

    tag_t = _ALIAS_TO_T.get(base_token)
    if tag_t is None:
        if base_token in {"mis", "qaa", "qab", "qac"}:
            return None
        # Unknown but syntactically valid codes: keep them, but only match
        # exactly (base == base).
        if len(base_token) == 3 and base_token.isalpha():
            tag_t = base_token
        else:
            return None

    one, _aliases = _LANGUAGE_TABLE.get(tag_t, (tag_t, ()))
    base = one if tag_t in _LANGUAGE_TABLE else base_token
    region = None
    for part in suffixes:
        if len(part) == 4 and part.isalpha():
            # A four-letter subtag is a script (Hans, Hant, Latn); skip it and
            # keep looking for a two-letter region.
            continue
        if len(part) in (2, 3) and (part.isalpha() or part.isdigit()):
            region = part.upper()
            break
    return Language(base=base, region=region, tag_t=tag_t, raw=raw)


def output_tag(language: Language) -> str:
    """Three-letter ISO 639-2/T code suitable for MP4/MKV track labels."""
    tag = language.tag_t.lower()
    if len(tag) == 3 and tag.isalpha():
        return tag
    raise ValueError(f"cannot express language {language.raw!r} as a 3-letter tag")


def match_scope(target: Language, candidate: Language) -> str:
    """Classify how a candidate relates to a target language.

    Returns one of ``"exact"``, ``"compatible"``, ``"region_conflict"`` or
    ``"other"``.  Only ``exact`` and ``compatible`` may be auto-selected.
    """
    if target.base != candidate.base:
        return "other"
    if target.region and candidate.region:
        return "exact" if target.region == candidate.region else "region_conflict"
    return "compatible"
