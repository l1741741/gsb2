import { LEVELS } from './engine/levels.js';
import { PuzzleApp } from './ui/ui.js';

/** Browser bootstrap. The Node test suite never imports this module. */
export function boot(): void {
  const canvas = document.getElementById('board') as HTMLCanvasElement | null;
  if (!canvas) throw new Error('#board canvas is required');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const levelSelect = document.getElementById('level-select') as HTMLSelectElement | null;
  if (levelSelect) {
    for (const level of LEVELS) {
      const option = document.createElement('option');
      option.value = level.id;
      option.textContent = level.name;
      levelSelect.appendChild(option);
    }
  }

  const panels = {
    conflict: document.getElementById('conflict')!,
    turn: document.getElementById('turn')!,
    crane: document.getElementById('crane')!,
    replay: document.getElementById('replay-status')!,
    replayMode: document.getElementById('replay-mode')!,
    log: document.getElementById('action-log') as HTMLTextAreaElement,
  };

  new PuzzleApp(ctx, canvas, panels);
}

if (typeof document !== 'undefined') {
  boot();
}
