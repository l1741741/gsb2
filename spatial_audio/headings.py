"""头部朝向表。

朝向由带时间戳的角度表给出。时间戳之间线性平滑过渡；跨越 ±180°
边界时走短的一边。第一条之前与最后一条之后保持端点朝向。
"""

import bisect

from .angles import unwrap_degrees


class HeadingTable:
    """按时间（秒）查询头部朝向。"""

    def __init__(self, points):
        """points 为 (time_seconds, angle_degrees) 序列，按时间升序。"""
        if not points:
            raise ValueError("头部朝向表至少需要一条记录")
        ordered = sorted((float(t), float(a)) for t, a in points)
        times = [p[0] for p in ordered]
        if any(times[i] == times[i - 1] for i in range(1, len(times))):
            raise ValueError("头部朝向表存在重复时间戳")
        self._times = times
        # 先展开，保证插值路径取短弧；展开后的数值本身只用于线性插值。
        self._unwrapped = unwrap_degrees([p[1] for p in ordered])

    @property
    def start_time(self) -> float:
        return self._times[0]

    @property
    def end_time(self) -> float:
        return self._times[-1]

    def heading_at(self, time_seconds: float) -> float:
        """返回该时刻的头部朝向（未折叠的连续角度，度）。"""
        t = float(time_seconds)
        times = self._times
        # 第一条之前保持端点朝向。
        if t <= times[0]:
            return self._unwrapped[0]
        # 最后一条之后保持端点朝向。
        if t >= times[-1]:
            return self._unwrapped[-1]
        idx = bisect.bisect_right(times, t)
        t0, t1 = times[idx - 1], times[idx]
        a0, a1 = self._unwrapped[idx - 1], self._unwrapped[idx]
        ratio = (t - t0) / (t1 - t0)
        return a0 + (a1 - a0) * ratio
