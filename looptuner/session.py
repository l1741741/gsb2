"""会话状态:把扫描参数、候选与锁定结果写入 JSON,供 lock/tune/export 复用。

文件中不写时间戳,同样的输入与参数反复运行得到字节一致的结果,便于复现核对。
"""

from __future__ import annotations

import json
import os
from dataclasses import asdict

from . import SCHEMA_VERSION
from .engine import Candidate


def save_session(path: str, payload: dict) -> None:
    payload = {"schema_version": SCHEMA_VERSION, **payload}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")
    os.replace(tmp, path)


def load_session(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if data.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"会话文件版本不兼容: {data.get('schema_version')} != {SCHEMA_VERSION}")
    return data


def candidate_to_dict(cand: Candidate) -> dict:
    return asdict(cand)


def candidate_from_dict(d: dict) -> Candidate:
    from .engine import ChannelMetric

    chs = [ChannelMetric(**m) for m in d.pop("channels", [])]
    return Candidate(channels=chs, **d)
