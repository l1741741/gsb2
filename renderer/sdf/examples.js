// Built-in example scenes. Camera = { target, yaw, pitch, dist, fov } with
// yaw/pitch in radians; pos = target + dist * dir(yaw, pitch).

export const EXAMPLES = {
  dentPair: {
    label: '双盒球形凹槽（先挖后并）',
    camera: { target: [0, 0.1, 0], yaw: 0.65, pitch: 0.32, dist: 7.5, fov: 50 },
    scene: {
      name: '双盒球形凹槽',
      carveColor: '#d94f4f',
      root: {
        op: 'smoothUnion',
        k: 0.2,
        children: [
          {
            op: 'subtract',
            children: [
              {
                shape: 'roundBox', name: '左盒', size: [2.2, 1.2, 1.4], radius: 0.18,
                translate: [-1.15, 0, 0], color: '#8fb4d9',
              },
              {
                shape: 'sphere', name: '左凹槽', radius: 0.55,
                translate: [-1.15, 0.55, 0.35],
              },
            ],
          },
          {
            op: 'subtract',
            children: [
              {
                shape: 'roundBox', name: '右盒', size: [2.2, 1.2, 1.4], radius: 0.18,
                translate: [1.15, 0, 0], rotate: [0, 15, 0], color: '#d9a05f',
              },
              {
                shape: 'sphere', name: '右凹槽', radius: 0.55,
                translate: [1.15, 0.55, 0.35],
              },
            ],
          },
        ],
      },
      // Eye inside the left box, looking up-forward at the dent it carries.
      insideView: { target: [-1.15, 0.15, 0.05], yaw: Math.PI, pitch: -0.45, dist: 0.45, fov: 70 },
    },
  },

  calibSpheres: {
    label: '对照球（球心间距 2.0）',
    camera: { target: [0, 0, 0], yaw: 0.5, pitch: 0.28, dist: 8, fov: 50 },
    scene: {
      name: '对照球',
      root: {
        op: 'union',
        children: [
          { shape: 'sphere', name: '球 A (x=-2)', radius: 0.5, translate: [-2, 0, 0], color: '#8fb4d9' },
          { shape: 'sphere', name: '球 B (x=0)', radius: 0.5, translate: [0, 0, 0], color: '#9fd98f' },
          { shape: 'sphere', name: '球 C (x=+2)', radius: 0.5, translate: [2, 0, 0], color: '#d9a05f' },
        ],
      },
      insideView: { target: [0, 0, 0], yaw: Math.PI / 2, pitch: 0, dist: 0.2, fov: 70 },
    },
  },
};

export const DEFAULT_EXAMPLE_ID = 'dentPair';
