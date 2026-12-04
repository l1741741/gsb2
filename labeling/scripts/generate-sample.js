// 样例场景生成器：程序化构造一份与 demo 同坐标系的 JSON。
// 场景内容：
// - housing 主机壳（盒体）+ cap 顶盖（圆柱）+ mounting 底座（小盒）；
// - 9 个标注锚点，其中前面 3 个投影位置非常接近（密集簇）；
// - baffle 挡板：铰链在主机壳上方，可绕 X 轴旋转到前方挡住三个密集锚点。
//
// 输出为纯数据（含静态三角面），demo 读取后按 baffleAngle 实时旋转挡板。

import { buildBox, buildCylinder } from '../src/mesh.js';

const COLORS = {
  housing: {
    default: '#7d93a3',
    front: '#8fa8b9',
    back: '#5f7482',
    left: '#6f8694',
    right: '#78909f',
    top: '#9db3c2',
    bottom: '#546875',
  },
  cap: '#a7bd9a',
  mounting: '#6b7a86',
  baffle: '#c88f5a',
};

const HOUSING = { center: { x: 0, y: 0, z: 0 }, half: { x: 1.8, y: 1.4, z: 1.2 } };
const HINGE = { x: 0, y: 1.5, z: 1.2 };

function anchors() {
  // 前面密集簇：三个锚点在正面上彼此仅相差 0.18 个世界单位，
  // 投影到屏幕后位置接近，用来验证“不能全挤在一个位置”。
  const clusterZ = HOUSING.half.z + 0.001;
  return [
    {
      id: 'bolt-upper',
      name: '上紧固螺栓',
      partId: 'housing',
      surfaceId: 'housing:face:front',
      position: { x: -0.18, y: 0.36, z: clusterZ },
      priority: 1,
      preferredSide: 'right',
    },
    {
      id: 'bolt-center',
      name: '定位销',
      partId: 'housing',
      surfaceId: 'housing:face:front',
      position: { x: 0, y: 0.18, z: clusterZ },
      priority: 2,
      preferredSide: 'right',
    },
    {
      id: 'bolt-lower',
      name: '下紧固螺栓',
      partId: 'housing',
      surfaceId: 'housing:face:front',
      position: { x: 0.18, y: 0.0, z: clusterZ },
      priority: 3,
      preferredSide: 'left',
    },
    {
      id: 'nameplate',
      name: '铭牌',
      partId: 'housing',
      surfaceId: 'housing:face:front',
      position: { x: -1.05, y: -0.85, z: clusterZ },
      priority: 5,
      preferredSide: 'left',
    },
    {
      id: 'side-port',
      name: '侧向接线口',
      partId: 'housing',
      surfaceId: 'housing:face:right',
      position: { x: HOUSING.half.x + 0.001, y: 0.1, z: -0.35 },
      priority: 4,
      preferredSide: 'right',
    },
    {
      id: 'rear-cover',
      name: '后盖检修口',
      partId: 'housing',
      surfaceId: 'housing:face:back',
      position: { x: 0.4, y: 0.2, z: -HOUSING.half.z - 0.001 },
      priority: 6,
      preferredSide: 'left',
    },
    {
      id: 'top-cap',
      name: '顶部透气帽',
      partId: 'cap',
      surfaceId: 'cap:face:top',
      // 圆柱顶在 y=2.5，锚点抬高 6cm，使带俯仰的视线在排除顶盖后不擦到侧面。
      position: { x: 0, y: 2.56, z: 0 },
      priority: 7,
      preferredSide: 'right',
    },
    {
      id: 'mount-foot',
      name: '安装脚座',
      partId: 'mounting',
      surfaceId: 'mounting:face:front',
      // 脚座整体前移到主机正面之前：中心 z=0.9、半深 0.45，前面在 z=1.35。
      position: { x: 0.6, y: -1.55, z: 1.351 },
      priority: 8,
      preferredSide: 'left',
    },
    {
      id: 'baffe-latch',
      name: '挡板锁扣',
      partId: 'baffle',
      surfaceId: 'baffle:face:bottom',
      // 关闭姿态下位于挡板下缘底面（-Y 侧）；挡板上翻 90° 后该面转向相机，可见。
      position: { x: 0.55, y: 0.379, z: 1.26 },
      priority: 9,
      preferredSide: 'right',
    },
  ];
}

function baffleTriangles() {
  // 数据姿态（0°，关闭）：板竖直垂在主机正面之前，与正面留 0.06 间隙。
  // 铰链 (0, 1.5, 1.2)，板厚 0.12、宽 2.6、高 2.2，顶面与铰链齐平。
  const center = { x: 0, y: HINGE.y - 1.1, z: HINGE.z + 0.06 };
  return buildBox(
    center,
    { x: 1.3, y: 1.1, z: 0.06 },
    'baffle',
    {
      default: COLORS.baffle,
      front: '#d79b62',
      back: '#b37c4b',
    },
  );
}

export function generateScene() {
  const staticTriangles = [
    ...buildBox(HOUSING.center, HOUSING.half, 'housing', COLORS.housing),
    ...buildCylinder({ x: 0, y: 1.4, z: 0 }, 0.55, 1.1, 24, 'cap', COLORS.cap),
    ...buildBox(
      { x: 0.6, y: -1.55, z: 0.9 },
      { x: 0.55, y: 0.18, z: 0.45 },
      'mounting',
      { default: COLORS.mounting },
    ),
  ];

  return {
    version: 1,
    coordinateSystem: {
      handedness: 'right',
      units: 'meter',
      precision: 3,
    },
    parts: [
      { id: 'housing', name: '主机壳' },
      { id: 'cap', name: '透气帽' },
      { id: 'mounting', name: '安装脚座' },
      { id: 'baffle', name: '可旋转挡板' },
    ],
    baffle: {
      partId: 'baffle',
      hinge: HINGE,
      axis: { x: 1, y: 0, z: 0 },
      // 角度约定（绕 +X 轴），数据中的板处于 0° 姿态：
      //   0°     板垂在主机正面之前（关闭，遮挡正面锚点）
      //   -90°   板向上翻到铰链前方水平（完全打开，正面露出）
      //   连续区间 [-90°, 0°]，越接近 0° 遮挡越完整
      restAngleDeg: 0,
      rangeDeg: [-90, 0],
    },
    triangles: [...staticTriangles, ...baffleTriangles()],
    anchors: anchors(),
  };
}
