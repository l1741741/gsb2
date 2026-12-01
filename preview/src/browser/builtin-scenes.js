// 本文件由 scripts/gen-builtin.mjs 从 scenes/*.json 自动生成，请勿手工编辑。
export const BUILTIN_SCENES = [
  {
    "id": "01-unequal-curves",
    "label": "场景一 · 不等长曲线：弧长计时 vs 控制点计时",
    "file": "01-unequal-curves.json",
    "data": {
      "format": "camera-path-project/v1",
      "name": "场景一 · 不等长曲线：弧长计时 vs 控制点计时",
      "ground": {
        "y": 0,
        "grid": true
      },
      "plans": [
        {
          "id": "A-arc-length",
          "name": "方案 A · 按实际弧长匀速（推荐）",
          "color": "#4dd0e1",
          "duration": 28,
          "timingMode": "arc",
          "loop": {
            "enabled": true,
            "wrap": "jump"
          },
          "note": "每段路程按实际长度分配时间，长弯与短弯速度一致；停顿插在紧凑弯控制点处，前后位置连续。",
          "path": {
            "kind": "catmullrom",
            "closed": false,
            "points": [
              [
                -16,
                1.6,
                9
              ],
              [
                -11,
                1.6,
                13
              ],
              [
                -5,
                1.6,
                13.5
              ],
              [
                -1,
                1.6,
                10
              ],
              [
                2.5,
                1.6,
                7
              ],
              [
                1.5,
                1.6,
                3.5
              ],
              [
                5,
                1.6,
                1
              ],
              [
                11,
                1.6,
                -2
              ],
              [
                13,
                1.6,
                -8
              ],
              [
                8,
                1.6,
                -13
              ],
              [
                0,
                1.6,
                -12
              ],
              [
                -8,
                1.6,
                -8
              ],
              [
                -13,
                1.6,
                -3
              ]
            ]
          },
          "pauses": [
            {
              "at": {
                "point": 5
              },
              "hold": 1.6,
              "label": "紧凑弯前停顿"
            }
          ],
          "targets": [
            {
              "id": "monument",
              "name": "中央纪念碑",
              "position": [
                0,
                2.6,
                0
              ],
              "color": "#ffd54f"
            },
            {
              "id": "east-gate",
              "name": "东侧拱门",
              "position": [
                12,
                2.8,
                -5
              ],
              "color": "#aed581"
            },
            {
              "id": "west-tower",
              "name": "西侧高塔",
              "position": [
                -11,
                6.2,
                -6
              ],
              "color": "#ce93d8"
            }
          ],
          "gaze": [
            {
              "at": {
                "fraction": 0
              },
              "target": "west-tower"
            },
            {
              "at": {
                "fraction": 0.22
              },
              "target": "monument"
            },
            {
              "at": {
                "point": 5
              },
              "target": "monument"
            },
            {
              "at": {
                "fraction": 0.62
              },
              "target": "east-gate"
            },
            {
              "at": {
                "fraction": 0.85
              },
              "target": "monument"
            },
            {
              "at": {
                "fraction": 1
              },
              "target": "west-tower"
            }
          ],
          "camera": {
            "fov": 55
          }
        },
        {
          "id": "B-control-points",
          "name": "方案 B · 按控制点个数均分（旧做法对照）",
          "color": "#ffb74d",
          "duration": 28,
          "timingMode": "control",
          "loop": {
            "enabled": true,
            "wrap": "jump"
          },
          "note": "同一条轨道，但每个控制点段分到相同时间；段长差异直接变成速度差异，过短弯会明显加快。",
          "path": {
            "kind": "catmullrom",
            "closed": false,
            "points": [
              [
                -16,
                1.6,
                9
              ],
              [
                -11,
                1.6,
                13
              ],
              [
                -5,
                1.6,
                13.5
              ],
              [
                -1,
                1.6,
                10
              ],
              [
                2.5,
                1.6,
                7
              ],
              [
                1.5,
                1.6,
                3.5
              ],
              [
                5,
                1.6,
                1
              ],
              [
                11,
                1.6,
                -2
              ],
              [
                13,
                1.6,
                -8
              ],
              [
                8,
                1.6,
                -13
              ],
              [
                0,
                1.6,
                -12
              ],
              [
                -8,
                1.6,
                -8
              ],
              [
                -13,
                1.6,
                -3
              ]
            ]
          },
          "pauses": [
            {
              "at": {
                "point": 5
              },
              "hold": 1.6,
              "label": "紧凑弯前停顿"
            }
          ],
          "targets": [
            {
              "id": "monument",
              "name": "中央纪念碑",
              "position": [
                0,
                2.6,
                0
              ],
              "color": "#ffd54f"
            },
            {
              "id": "east-gate",
              "name": "东侧拱门",
              "position": [
                12,
                2.8,
                -5
              ],
              "color": "#aed581"
            },
            {
              "id": "west-tower",
              "name": "西侧高塔",
              "position": [
                -11,
                6.2,
                -6
              ],
              "color": "#ce93d8"
            }
          ],
          "gaze": [
            {
              "at": {
                "fraction": 0
              },
              "target": "west-tower"
            },
            {
              "at": {
                "fraction": 0.22
              },
              "target": "monument"
            },
            {
              "at": {
                "point": 5
              },
              "target": "monument"
            },
            {
              "at": {
                "fraction": 0.62
              },
              "target": "east-gate"
            },
            {
              "at": {
                "fraction": 0.85
              },
              "target": "monument"
            },
            {
              "at": {
                "fraction": 1
              },
              "target": "west-tower"
            }
          ],
          "camera": {
            "fov": 55
          }
        }
      ]
    }
  },
  {
    "id": "02-pause-hold",
    "label": "场景二 · 暂停保持与循环首尾（接合 / 跳回）",
    "file": "02-pause-hold.json",
    "data": {
      "format": "camera-path-project/v1",
      "name": "场景二 · 暂停保持与循环首尾（接合 / 跳回）",
      "ground": {
        "y": 0,
        "grid": true
      },
      "plans": [
        {
          "id": "A-join-closed",
          "name": "方案 A · 闭合环线 + 接合循环",
          "color": "#4dd0e1",
          "duration": 22,
          "timingMode": "arc",
          "loop": {
            "enabled": true,
            "wrap": "join"
          },
          "note": "闭合轨道，三个停顿分别保持 1.2 / 2.6 / 0.8 秒；循环首尾是同一点同一朝向，播放无缝接合。",
          "path": {
            "kind": "catmullrom",
            "closed": true,
            "points": [
              [
                10,
                1.8,
                0
              ],
              [
                7,
                1.8,
                7
              ],
              [
                0,
                1.8,
                10
              ],
              [
                -8,
                1.8,
                7
              ],
              [
                -10,
                1.8,
                0
              ],
              [
                -7,
                1.8,
                -8
              ],
              [
                0,
                1.8,
                -11
              ],
              [
                8,
                1.8,
                -7
              ]
            ]
          },
          "pauses": [
            {
              "at": {
                "fraction": 0.25
              },
              "hold": 1.2,
              "label": "北侧灯柱停顿"
            },
            {
              "at": {
                "fraction": 0.5
              },
              "hold": 2.6,
              "label": "西侧全景长停顿"
            },
            {
              "at": {
                "fraction": 0.75
              },
              "hold": 0.8,
              "label": "南侧拱门停顿"
            }
          ],
          "targets": [
            {
              "id": "stage",
              "name": "中心舞台",
              "position": [
                0,
                1.4,
                0
              ],
              "color": "#ffd54f"
            },
            {
              "id": "north-lamp",
              "name": "北侧灯柱",
              "position": [
                0,
                4.6,
                13.6
              ],
              "color": "#aed581"
            },
            {
              "id": "south-arch",
              "name": "南侧拱门",
              "position": [
                0,
                4.2,
                -14.6
              ],
              "color": "#ce93d8"
            }
          ],
          "gaze": [
            {
              "at": {
                "fraction": 0
              },
              "target": "stage"
            },
            {
              "at": {
                "fraction": 0.25
              },
              "target": "north-lamp"
            },
            {
              "at": {
                "fraction": 0.5
              },
              "target": "stage"
            },
            {
              "at": {
                "fraction": 0.75
              },
              "target": "south-arch"
            },
            {
              "at": {
                "fraction": 1
              },
              "target": "stage"
            }
          ],
          "camera": {
            "fov": 52
          }
        },
        {
          "id": "B-jump-open",
          "name": "方案 B · 开放路线 + 编辑意图跳回",
          "color": "#f06292",
          "duration": 18,
          "timingMode": "arc",
          "loop": {
            "enabled": true,
            "wrap": "jump"
          },
          "note": "开放走道，两个停顿保持；走到终点后按编辑意图硬切回起点，首尾位置不同是预期行为。",
          "path": {
            "kind": "catmullrom",
            "closed": false,
            "points": [
              [
                -12,
                1.6,
                6
              ],
              [
                -8,
                1.6,
                2
              ],
              [
                -4,
                1.6,
                4
              ],
              [
                0,
                1.6,
                0
              ],
              [
                4,
                1.6,
                3
              ],
              [
                8,
                1.6,
                -1
              ],
              [
                12,
                1.6,
                2
              ]
            ]
          },
          "pauses": [
            {
              "at": {
                "point": 2
              },
              "hold": 2.2,
              "label": "中段保持 A"
            },
            {
              "at": {
                "point": 4
              },
              "hold": 1.4,
              "label": "中段保持 B"
            }
          ],
          "targets": [
            {
              "id": "hall",
              "name": "中央展厅",
              "position": [
                0,
                2.4,
                0
              ],
              "color": "#ffd54f"
            },
            {
              "id": "end-sign",
              "name": "终点标牌",
              "position": [
                12,
                3.2,
                2
              ],
              "color": "#aed581"
            }
          ],
          "gaze": [
            {
              "time": 0,
              "target": "hall"
            },
            {
              "at": {
                "point": 2
              },
              "target": "hall"
            },
            {
              "at": {
                "point": 4
              },
              "target": "end-sign"
            },
            {
              "time": 18,
              "target": "end-sign"
            }
          ],
          "camera": {
            "fov": 58
          }
        }
      ]
    }
  },
  {
    "id": "03-up-degeneracy",
    "label": "场景三 · 上方向退化与关注点重合（不翻转 + 区段提示）",
    "file": "03-up-degeneracy.json",
    "data": {
      "format": "camera-path-project/v1",
      "name": "场景三 · 上方向退化与关注点重合（不翻转 + 区段提示）",
      "ground": {
        "y": 0,
        "grid": true
      },
      "plans": [
        {
          "id": "C-up-degeneracy",
          "name": "方案 C · 绕塔仰拍（稳健朝向）",
          "color": "#4dd0e1",
          "duration": 22,
          "timingMode": "arc",
          "loop": {
            "enabled": true,
            "wrap": "jump"
          },
          "degeneracy": {
            "coincideDistance": 0.6,
            "upAngleDeg": 12
          },
          "note": "路线从塔旁 1 米处经过并仰拍 20 米塔顶：视线几乎平行于世界上方向；另有一个关注点正好落在轨道控制点上（机位与关注点重合）。这些区段会被标红，朝向用连续框架保持，不会翻转。",
          "path": {
            "kind": "catmullrom",
            "closed": false,
            "points": [
              [
                -11,
                1.6,
                -7
              ],
              [
                -7,
                1.6,
                -3
              ],
              [
                -3,
                1.6,
                0.5
              ],
              [
                0.9,
                1.6,
                0.3
              ],
              [
                3.2,
                1.6,
                -1.2
              ],
              [
                6.5,
                1.6,
                -4.5
              ],
              [
                9.5,
                1.6,
                0.5
              ],
              [
                8,
                1.6,
                6
              ],
              [
                3,
                1.6,
                8.5
              ],
              [
                -3,
                1.6,
                8
              ],
              [
                -8,
                1.6,
                5
              ]
            ]
          },
          "pauses": [
            {
              "at": {
                "point": 6
              },
              "hold": 1.4,
              "label": "绕塔后停顿"
            }
          ],
          "targets": [
            {
              "id": "spire",
              "name": "塔顶（仰拍目标，高 20m）",
              "position": [
                0,
                20,
                0
              ],
              "color": "#ce93d8"
            },
            {
              "id": "tower-base",
              "name": "塔基",
              "position": [
                0,
                0.4,
                0
              ],
              "color": "#90a4ae"
            },
            {
              "id": "gate",
              "name": "轨道上的关注门（与 P3 重合）",
              "position": [
                0.9,
                1.6,
                0.3
              ],
              "color": "#ff8a65"
            }
          ],
          "gaze": [
            {
              "at": {
                "fraction": 0
              },
              "target": "spire"
            },
            {
              "at": {
                "point": 3
              },
              "target": "gate"
            },
            {
              "at": {
                "point": 4
              },
              "target": "spire"
            },
            {
              "at": {
                "fraction": 0.72
              },
              "target": "spire"
            },
            {
              "at": {
                "fraction": 1
              },
              "target": "spire"
            }
          ],
          "camera": {
            "fov": 55
          }
        }
      ]
    }
  }
];
