// Node 端程序示例构建：SoftwareCanvas 光栅化 sample-layout，产出 RGBA 图像与缩放后的区域。
import { SoftwareCanvas } from './software-canvas.js';
import {
  BASE_WIDTH,
  BASE_HEIGHT,
  paintLibraryPage,
  buildSampleRegions,
} from './sample-layout.js';

/**
 * 生成指定缩放级别的示例馆藏页。
 * @param {number} scale 1/2/3 ...（设计坐标整体放大，羽化与字号同步）
 */
export function buildLibraryFixture(scale = 1) {
  const width = Math.round(BASE_WIDTH * scale);
  const height = Math.round(BASE_HEIGHT * scale);
  const canvas = new SoftwareCanvas(width, height);
  paintLibraryPage(canvas, scale);
  const regions = buildSampleRegions(scale);
  return {
    scale,
    width,
    height,
    data: canvas.data,
    canvas,
    regions,
  };
}
