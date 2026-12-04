"""Configuration model for the true-peak limiter."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Iterable

DEFAULT_LIMIT_DB = -1.0
DEFAULT_OVERSAMPLE = 8
DEFAULT_LOOKAHEAD_MS = 5.0
DEFAULT_RELEASE_MS = 100.0
DEFAULT_GUARD_DB = 0.1
DEFAULT_MERGE_GAP_MS = 10.0

MAX_CHANNELS = 8
MAX_OVERSAMPLE = 16


class ConfigError(ValueError):
    """Raised when the configuration cannot be applied to the input."""


@dataclass(frozen=True)
class GroupConfig:
    name: str
    channels: tuple[int, ...]  # zero-based channel indices
    configured: bool = True  # False for automatically-created solo groups


@dataclass
class LimiterConfig:
    limit_db: float = DEFAULT_LIMIT_DB
    oversample: int = DEFAULT_OVERSAMPLE
    half_width: int = 16
    lookahead_ms: float = DEFAULT_LOOKAHEAD_MS
    release_ms: float = DEFAULT_RELEASE_MS
    guard_db: float = DEFAULT_GUARD_DB
    merge_gap_ms: float = DEFAULT_MERGE_GAP_MS
    channel_names: list[str] = field(default_factory=list)
    groups: list[GroupConfig] = field(default_factory=list)

    def resolved_groups(self, channel_count: int) -> list[GroupConfig]:
        """Return every channel covered by exactly one group."""
        if channel_count < 1 or channel_count > MAX_CHANNELS:
            raise ConfigError(
                "channel count must be between 1 and %d (got %d)"
                % (MAX_CHANNELS, channel_count)
            )

        explicit = list(self.groups)
        seen: dict[int, str] = {}
        for group in explicit:
            if not isinstance(group.name, str) or not group.name.strip():
                raise ConfigError("every group needs a non-empty name")
            if not group.channels:
                raise ConfigError("group %r has no channels" % group.name)
            for ch in group.channels:
                if not isinstance(ch, int):
                    raise ConfigError(
                        "group %r contains a non-integer channel %r"
                        % (group.name, ch)
                    )
                if ch < 0 or ch >= channel_count:
                    raise ConfigError(
                        "group %r refers to channel %d but the input has %d channels"
                        % (group.name, ch, channel_count)
                    )
                if ch in seen:
                    raise ConfigError(
                        "channel %d is in both group %r and %r; a channel may "
                        "belong to at most one group" % (ch, seen[ch], group.name)
                    )
                seen[ch] = group.name
        names = [g.name for g in explicit]
        if len(set(names)) != len(names):
            raise ConfigError("group names must be unique")

        result = list(explicit)
        for ch in range(channel_count):
            if ch not in seen:
                auto_name = "channel_%d" % ch
                while auto_name in names:
                    auto_name += "_"
                names.append(auto_name)
                result.append(GroupConfig(auto_name, (ch,), configured=False))
        return result

    def channel_labels(self, channel_count: int) -> list[str]:
        labels = []
        for ch in range(channel_count):
            if ch < len(self.channel_names) and self.channel_names[ch]:
                labels.append(str(self.channel_names[ch]))
            else:
                labels.append("channel_%d" % ch)
        return labels

    def validate(self) -> None:
        if (
            isinstance(self.oversample, bool)
            or not isinstance(self.oversample, int)
            or not (4 <= self.oversample <= MAX_OVERSAMPLE)
        ):
            raise ConfigError(
                "oversample must be an integer between 4 and %d (got %r)"
                % (MAX_OVERSAMPLE, self.oversample)
            )
        if not isinstance(self.half_width, int) or self.half_width < 4:
            raise ConfigError("half_width must be an integer >= 4")
        if self.lookahead_ms < 0:
            raise ConfigError("lookahead_ms must be >= 0")
        if self.release_ms < 0:
            raise ConfigError("release_ms must be >= 0")
        if self.guard_db < 0:
            raise ConfigError("guard_db must be >= 0")
        if self.limit_db - self.guard_db < -120.0:
            raise ConfigError(
                "limit_db - guard_db must stay above -120 dBFS (got %s)"
                % (self.limit_db - self.guard_db)
            )
        if self.merge_gap_ms < 0:
            raise ConfigError("merge_gap_ms must be >= 0")
        if self.limit_db > 0:
            raise ConfigError("limit_db must be <= 0 dBFS (got %r)" % self.limit_db)

    def to_dict(self) -> dict:
        return {
            "limit_db": self.limit_db,
            "oversample": self.oversample,
            "half_width": self.half_width,
            "lookahead_ms": self.lookahead_ms,
            "release_ms": self.release_ms,
            "guard_db": self.guard_db,
            "merge_gap_ms": self.merge_gap_ms,
            "channel_names": list(self.channel_names),
            "groups": [
                {
                    "name": g.name,
                    "channels": list(g.channels),
                    "configured": g.configured,
                }
                for g in self.groups
            ],
        }


def _parse_groups(raw: object) -> list[GroupConfig]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ConfigError("'groups' must be a list of group objects")
    groups = []
    for item in raw:
        if not isinstance(item, dict):
            raise ConfigError("each group must be an object with name and channels")
        if "name" not in item or "channels" not in item:
            raise ConfigError("each group needs a 'name' and a 'channels' list")
        channels = item["channels"]
        if not isinstance(channels, list) or not all(
            isinstance(c, int) and not isinstance(c, bool) for c in channels
        ):
            raise ConfigError(
                "group %r: 'channels' must be a list of zero-based integers"
                % item.get("name")
            )
        groups.append(GroupConfig(str(item["name"]), tuple(channels)))
    return groups


def _number(data: dict, key: str, default: float, label: str) -> float:
    value = data.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError("%s must be a number (got %r)" % (label, value))
    return float(value)


def _integer(data: dict, key: str, default: int, label: str) -> int:
    value = data.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError("%s must be an integer (got %r)" % (label, value))
    return value


def parse_config(data: dict) -> LimiterConfig:
    if not isinstance(data, dict):
        raise ConfigError("configuration must be a JSON object")
    known = {
        "limit_db",
        "oversample",
        "half_width",
        "lookahead_ms",
        "release_ms",
        "guard_db",
        "merge_gap_ms",
        "channel_names",
        "groups",
    }
    unknown = sorted(set(data) - known)
    if unknown:
        raise ConfigError("unknown configuration keys: %s" % ", ".join(unknown))

    channel_names = data.get("channel_names", [])
    if not isinstance(channel_names, list) or not all(
        isinstance(n, str) for n in channel_names
    ):
        raise ConfigError("'channel_names' must be a list of strings")
    if len(channel_names) > MAX_CHANNELS:
        raise ConfigError("at most %d channel names are allowed" % MAX_CHANNELS)

    config = LimiterConfig(
        limit_db=_number(data, "limit_db", DEFAULT_LIMIT_DB, "limit_db"),
        oversample=_integer(data, "oversample", DEFAULT_OVERSAMPLE, "oversample"),
        half_width=_integer(data, "half_width", 16, "half_width"),
        lookahead_ms=_number(data, "lookahead_ms", DEFAULT_LOOKAHEAD_MS, "lookahead_ms"),
        release_ms=_number(data, "release_ms", DEFAULT_RELEASE_MS, "release_ms"),
        guard_db=_number(data, "guard_db", DEFAULT_GUARD_DB, "guard_db"),
        merge_gap_ms=_number(data, "merge_gap_ms", DEFAULT_MERGE_GAP_MS, "merge_gap_ms"),
        channel_names=[str(n) for n in channel_names],
        groups=_parse_groups(data.get("groups")),
    )
    config.validate()
    return config


def load_config(path: str | None) -> LimiterConfig:
    if path is None:
        config = LimiterConfig()
        config.validate()
        return config
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except OSError as exc:
        raise ConfigError("cannot read configuration %r: %s" % (path, exc)) from exc
    except json.JSONDecodeError as exc:
        raise ConfigError("configuration %r is not valid JSON: %s" % (path, exc)) from exc
    return parse_config(data)


def apply_overrides(config: LimiterConfig, overrides: dict) -> LimiterConfig:
    """Apply CLI overrides (None values are ignored) and re-validate."""
    fields = (
        "limit_db",
        "oversample",
        "half_width",
        "lookahead_ms",
        "release_ms",
        "guard_db",
        "merge_gap_ms",
    )
    for name in fields:
        if overrides.get(name) is not None:
            setattr(config, name, overrides[name])
    config.validate()
    return config


def parse_channel_list(text: str) -> Iterable[int]:
    """Parse a ``0,2-3`` style channel specification."""
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            first, last = part.split("-", 1)
            try:
                a, b = int(first), int(last)
            except ValueError:
                raise ConfigError("invalid channel range %r" % part) from None
            if a > b:
                raise ConfigError("invalid descending channel range %r" % part)
            for ch in range(a, b + 1):
                yield ch
        else:
            try:
                yield int(part)
            except ValueError:
                raise ConfigError("invalid channel index %r" % part) from None
