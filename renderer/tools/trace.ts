import { scenarios, runScenario } from '../src/physics/index.ts';
import { scenarioById } from '../src/physics/scenarios.ts';

const scenarioId = process.argv[2];
const selected = scenarioId ? [scenarioById(scenarioId)] : scenarios;

for (const scenario of selected) {
  const simulation = runScenario(scenario);
  const eventsByStep = new Map(simulation.events.map((event) => [event.step, event]));

  console.log(`\n=== ${scenario.id} — ${scenario.title}`);
  console.log(scenario.description);
  console.log(`fixedStep=${simulation.fixedStep}s steps=${simulation.totalSteps}`);
  console.log('step   t        x        y        vx       vy       on        drop      event');
  for (const entry of simulation.timeline) {
    const state = entry.state;
    const event = eventsByStep.get(entry.index === 0 ? -1 : entry.index - 1);
    const eventText = event ? `${event.type}:${event.platformId}@${event.time.toFixed(4)}` : '';
    console.log([
      String(entry.index).padStart(4),
      entry.time.toFixed(4).padStart(8),
      state.x.toFixed(2).padStart(8),
      state.y.toFixed(2).padStart(8),
      state.vx.toFixed(1).padStart(8),
      state.vy.toFixed(1).padStart(8),
      String(state.groundedOn ?? '-').padEnd(10),
      String(state.droppedFrom ?? '-').padEnd(10),
      eventText,
    ].join(' '));
  }

  console.log('\n--- contact timeline (one char per step, first 150 steps)');
  const rows = new Map<string, string[]>();
  for (const entry of simulation.timeline.slice(1)) {
    for (const pose of entry.platforms) {
      if (!rows.has(pose.id)) rows.set(pose.id, []);
      const contact = simulation.events.some((event) => event.platformId === pose.id
        && event.step === entry.index - 1
        && (event.type === 'land' || event.type === 'drop' || event.type === 'leave'));
      rows.get(pose.id)!.push(contact ? 'C' : entry.state.groundedOn === pose.id ? '=' : '.');
    }
  }
  for (const [id, marks] of rows) {
    console.log(id.padEnd(10), marks.join(''));
  }
  console.log('legend: C=event at that step, ==carrying, .=none');
}
