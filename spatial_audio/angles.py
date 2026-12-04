"""角度工具。

全部以度为单位：正前 0°，向右为正，角度可以超出 ±180° 或一整圈。
"""

import math


def wrap_pi(angle_deg: float) -> float:
    """把任意角度折叠到 (-180, 180]。

    正负 180° 指向同一方向，统一折叠为 +180°，保证表示唯一。
    """
    wrapped = (float(angle_deg) + 180.0) % 360.0 - 180.0
    if wrapped == -180.0:
        return 180.0
    return wrapped


def unwrap_degrees(angles):
    """展开角度序列，相邻两点始终走短的一边。

    例如 [170, -170] 会展开为 [170, 190]，即顺时针跨过 ±180° 边界，
    而不是反向转 340°。输入可以超过一圈，输出不做折叠。
    """
    if not angles:
        raise ValueError("角度序列不能为空")
    out = [float(angles[0])]
    for value in angles[1:]:
        delta = (float(value) - out[-1] + 180.0) % 360.0 - 180.0
        out.append(out[-1] + delta)
    return out


def sind(angle_deg: float) -> float:
    """角度（度）的正弦。"""
    return math.sin(math.radians(angle_deg))


def cosd(angle_deg: float) -> float:
    """角度（度）的余弦。"""
    return math.cos(math.radians(angle_deg))
