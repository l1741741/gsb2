import { OutlineApp } from '../src/app.js';
import { normalizeColor } from '../src/color.js';

const canvas = document.querySelector('#view');
const controls = {
  lineWidth: document.querySelector('#line-width'),
  lineWidthValue: document.querySelector('#line-width-value'),
  visibleColor: document.querySelector('#visible-color'),
  hiddenColor: document.querySelector('#hidden-color'),
  multiColor: document.querySelector('#multi-color'),
  showHidden: document.querySelector('#show-hidden'),
  dashed: document.querySelector('#dashed'),
  dashLength: document.querySelector('#dash-length'),
  dashLengthValue: document.querySelector('#dash-length-value'),
  scenario: document.querySelector('#scenario-buttons'),
  scenarioDescription: document.querySelector('#scenario-description'),
  clearSelection: document.querySelector('#clear-selection'),
  screenshotPair: document.querySelector('#screenshot-pair'),
};

const app = new OutlineApp(canvas, {
  controls,
  selectionList: document.querySelector('#selection-list'),
  selectionCount: document.querySelector('#selection-count'),
});

// Sync the renderer with the initial control panel values, then apply the
// per-part tint palette used for touching selected parts.
app.renderer.updateSettings({
  showHidden: controls.showHidden.checked,
  hiddenDashed: controls.dashed.checked,
  hiddenColor: normalizeColor(controls.hiddenColor.value),
});
app.multiColor = controls.multiColor.checked;

// Keep a stable handle for console debugging.
window.outlineApp = app;
