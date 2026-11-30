// 预览应用的无 DOM 核心：持有模型/进度/相机/选择，产出每帧渲染数据。
// main.js 负责浏览器事件与 Canvas 绘制，本模块可在 node 下直接测试。

import { classifyContacts, contactMap } from './geometry.js';
import { buildRig, faceWorldPoints, solveState, worldPoint } from './kinematics.js';
import { seamGap } from './seam.js';
import { camera } from './view.js';

export class FoldPreview {
  constructor(model, { width = 960, height = 540 } = {}) {
    this.model = model;
    this.rig = buildRig(model);
    this.progress = 0;
    this.view = { yaw: 0.65, pitch: 0.5, zoom: 110, width, height };
    this.selectedFace = null;
    this.selectedContactKey = null;
    this._state = null;
    this._contacts = null;
    this._contactIndex = null;
    this._gap = undefined;
    this.update();
  }

  resize(width, height) {
    this.view.width = width;
    this.view.height = height;
  }

  setProgress(t) {
    this.progress = Math.min(1, Math.max(0, Number(t) || 0));
    this.update();
  }

  setCamera(patch) {
    this.view = { ...this.view, ...patch };
  }

  selectFace(faceId) {
    this.selectedFace = faceId;
  }

  selectContact(key) {
    this.selectedContactKey = key;
    if (key) {
      const contact = this._contactIndex.get(key);
      this.selectedFace = contact ? contact.faceA : null;
    }
  }

  // 每个进度重新从平面布局求解，无累积状态——往返拖动结果可重复。
  update() {
    this._state = solveState(this.model, this.progress, this.rig);
    this._contacts = classifyContacts(this.model, this._state);
    this._contactIndex = contactMap(this._contacts);
    this._gap = this.model.targetSeam ? seamGap(this.model, this._state) : null;
    return this.frame();
  }

  frame() {
    const cam = camera(this.view);
    const faces = this.model.faces.map((face) => {
      const points3d = faceWorldPoints(this.model, this._state, face.id);
      return {
        id: face.id,
        points3d,
        projected: points3d.map((p) => cam.project(p)),
        depth: points3d.reduce((sum, p) => sum + cam.project(p).depth, 0) / points3d.length,
      };
    });
    const creases = this.model.creases.map((crease) => {
      const [u, w] = crease.edgeA;
      const vu = this.model.vertexList[this.model.vertexIndex.get(u)];
      const vw = this.model.vertexList[this.model.vertexIndex.get(w)];
      const a = worldPoint(this._state, crease.a, [vu.x, vu.y]);
      const b = worldPoint(this._state, crease.a, [vw.x, vw.y]);
      return { id: crease.id, a, b, pa: cam.project(a), pb: cam.project(b) };
    });
    return {
      name: this.model.name,
      progress: this.progress,
      camera: cam,
      faces,
      creases,
      contacts: this._contacts,
      contactIndex: this._contactIndex,
      gap: this._gap,
      selectedFace: this.selectedFace,
      selectedContactKey: this.selectedContactKey,
    };
  }

  // 画布点选：返回最靠近点击位置且在多边形内的面。
  pickFace(screenX, screenY) {
    const frame = this.frame();
    const ordered = [...frame.faces].sort((a, b) => b.depth - a.depth);
    for (const face of ordered) {
      if (pointInPolygon(screenX, screenY, face.projected.map((p) => [p.x, p.y]))) {
        return face.id;
      }
    }
    return null;
  }
}

function pointInPolygon(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
