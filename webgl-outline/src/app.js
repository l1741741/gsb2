// Application controller: wires the renderer, camera and DOM controls together.
// All state transitions live here so the page itself stays declarative.

import { OutlineRenderer } from './renderer.js';
import { OrbitCamera } from './camera.js';
import { buildScenario, SCENARIOS } from './scenario.js';
import { pickPart } from './picking.js';
import { mat4Multiply } from './math.js';
import { normalizeColor, parseColor, rgbToCss, tintColor } from './color.js';

export class OutlineApp {
  constructor(canvas, refs) {
    this.canvas = canvas;
    this.refs = refs;
    this.renderer = new OutlineRenderer(canvas, { preserveDrawingBuffer: true });
    this.camera = new OrbitCamera();
    this.scenarioId = 'partial';
    this.multiColor = true;
    this.pointerDrag = null;
    this.#loadScenario('partial');
    this.#bindEvents();
    this.#applyColors();
    this.#resize();
    this.draw();
  }

  #loadScenario(id) {
    this.scenarioId = id;
    this.scenario = buildScenario(id);
    this.camera.reset(this.scenario.camera);
    this.selection = [...this.scenario.selection];
    this.renderer.setParts(this.scenario.parts);
    this.renderer.setSelection(this.selection);
    this.#syncSelectionPanel();
    this.#syncScenarioUi();
  }

  #bindEvents() {
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (event) => {
      canvas.setPointerCapture(event.pointerId);
      this.pointerDrag = { x: event.clientX, y: event.clientY, moved: false };
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!this.pointerDrag) return;
      const dx = event.clientX - this.pointerDrag.x;
      const dy = event.clientY - this.pointerDrag.y;
      if (Math.hypot(dx, dy) > 3) this.pointerDrag.moved = true;
      this.pointerDrag.x = event.clientX;
      this.pointerDrag.y = event.clientY;
      this.camera.rotate(-dx * 0.006, -dy * 0.006);
      this.draw();
    });
    canvas.addEventListener('pointerup', (event) => {
      if (this.pointerDrag && !this.pointerDrag.moved) this.#pick(event);
      this.pointerDrag = null;
    });
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      this.camera.dolly(Math.exp(event.deltaY * 0.0012));
      this.draw();
    }, { passive: false });

    const { controls } = this.refs;
    controls.lineWidth.addEventListener('input', () => {
      const value = Number(controls.lineWidth.value);
      this.renderer.updateSettings({ lineWidth: value });
      controls.lineWidthValue.textContent = value.toFixed(1);
      this.draw();
    });
    controls.visibleColor.addEventListener('input', () => {
      this.multiColor = false;
      controls.multiColor.checked = false;
      this.#applyColors();
    });
    controls.hiddenColor.addEventListener('input', () => this.#applyColors());
    controls.multiColor.addEventListener('change', () => {
      this.multiColor = controls.multiColor.checked;
      this.#applyColors();
    });
    controls.showHidden.addEventListener('change', () => {
      this.renderer.updateSettings({ showHidden: controls.showHidden.checked });
      this.draw();
    });
    controls.dashed.addEventListener('change', () => {
      this.renderer.updateSettings({ hiddenDashed: controls.dashed.checked });
      this.draw();
    });
    controls.dashLength.addEventListener('input', () => {
      const value = Number(controls.dashLength.value);
      this.renderer.updateSettings({ dashLength: value });
      controls.dashLengthValue.textContent = value.toFixed(0);
      this.draw();
    });
    controls.scenario.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-scenario]');
      if (!button) return;
      this.#loadScenario(button.dataset.scenario);
      this.#applyColors();
      this.draw();
    });
    controls.clearSelection.addEventListener('click', () => {
      this.selection = [];
      this.renderer.setSelection(this.selection);
      this.#syncSelectionPanel();
      this.draw();
    });
    controls.screenshotPair.addEventListener('click', () => this.#savePair());

    window.addEventListener('resize', () => {
      this.#resize();
      this.draw();
    });
    if (window.matchMedia) {
      const query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      query.addEventListener?.('change', () => {
        this.#resize();
        this.draw();
      });
    }
  }

  #pick(event) {
    const rect = this.canvas.getBoundingClientRect();
    const ndcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((event.clientY - rect.top) / rect.height) * 2;
    const ray = this.camera.rayForNdc(ndcX, ndcY, rect.width / rect.height);
    const hitId = pickPart(ray, this.scenario.parts);
    if (hitId === null) return;
    if (event.shiftKey) {
      if (this.selection.includes(hitId)) {
        this.selection = this.selection.filter((id) => id !== hitId);
      } else {
        this.selection = [...this.selection, hitId];
      }
    } else {
      this.selection = [hitId];
    }
    this.renderer.setSelection(this.selection);
    this.#applyColors();
    this.#syncSelectionPanel();
    this.draw();
  }

  #applyColors() {
    const { controls } = this.refs;
    const hidden = normalizeColor(controls.hiddenColor.value);
    this.renderer.updateSettings({ hiddenColor: hidden });
    if (this.multiColor) {
      // Give every selected part its own tint so touching parts stay distinct.
      this.renderer.visibleColorByPart = new Map(
        this.selection.map((id, index) => [id, normalizeColor(tintColor(index))]),
      );
      if (this.selection.length > 0) {
        controls.visibleColor.value = rgbToCss(parseColor(tintColor(0)));
      }
    } else {
      this.renderer.visibleColorByPart = new Map();
      this.renderer.updateSettings({
        visibleColor: normalizeColor(controls.visibleColor.value),
      });
    }
    this.draw();
  }

  draw() {
    const aspect = this.canvas.clientWidth / this.canvas.clientHeight;
    const viewProj = mat4Multiply(
      this.camera.projectionMatrix(aspect),
      this.camera.viewMatrix(),
    );
    this.renderer.render(viewProj);
  }

  #resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.renderer.resize(rect.width, rect.height, window.devicePixelRatio || 1);
  }

  #syncSelectionPanel() {
    const { selectionList, selectionCount } = this.refs;
    selectionCount.textContent = String(this.selection.length);
    if (this.selection.length === 0) {
      selectionList.textContent = '（未选择）';
      return;
    }
    selectionList.textContent = this.selection
      .map((id) => {
        const part = this.scenario.parts.find((candidate) => candidate.id === id);
        return `#${id} ${part?.label ?? ''}`.trim();
      })
      .join('、');
  }

  #syncScenarioUi() {
    const { controls } = this.refs;
    controls.scenario.querySelectorAll('button[data-scenario]').forEach((button) => {
      button.classList.toggle('active', button.dataset.scenario === this.scenarioId);
    });
    controls.scenarioDescription.textContent = this.scenario.description;
  }

  // Saves two PNGs from the identical camera: hint on and hint off. The
  // selection, line width, colors and viewport are untouched between them.
  async #savePair() {
    if (this.capturing) return;
    this.capturing = true;
    const { controls } = this.refs;
    const button = controls.screenshotPair;
    button.disabled = true;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = `${this.scenarioId}-${stamp}`;
    const previousShowHidden = controls.showHidden.checked;

    const capture = (suffix) => {
      this.draw();
      const link = document.createElement('a');
      link.download = `${base}-${suffix}.png`;
      link.href = this.canvas.toDataURL('image/png');
      link.click();
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    try {
      controls.showHidden.checked = true;
      this.renderer.updateSettings({ showHidden: true });
      capture('hint-on');
      await wait(150);

      controls.showHidden.checked = false;
      this.renderer.updateSettings({ showHidden: false });
      capture('hint-off');
      await wait(150);
    } finally {
      controls.showHidden.checked = previousShowHidden;
      this.renderer.updateSettings({ showHidden: previousShowHidden });
      this.draw();
      button.disabled = false;
      this.capturing = false;
    }
  }

  static scenarios() {
    return SCENARIOS;
  }
}
