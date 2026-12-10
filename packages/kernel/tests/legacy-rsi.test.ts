import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { now } from '../../../fixtures/templates/kernel.js';
import type { KernelEvent } from '../src/index.js';
import {
  applyEvents,
  computeCanonicalDigest,
  initFork,
  projectTrajectory,
  resolveGraphOutputs,
} from '../src/index.js';

test('replay and fork a recorded pre-extraction RSI v1 run (293629b)', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./legacy-rsi-v1.json', import.meta.url), 'utf8'),
  );
  const events: KernelEvent[] = fixture.events;
  const facts = applyEvents(null, events);
  expect(computeCanonicalDigest(facts)).toBe(fixture.factsDigest);
  expect(computeCanonicalDigest(projectTrajectory(facts))).toBe(fixture.trajectoryDigest);
  expect(resolveGraphOutputs(facts, facts.rootFrameId, facts.completedOutcome!)).toEqual({
    ok: true,
    outputs: fixture.outputs,
  });
  const fork = initFork(
    {
      newRunId: 'legacy-child',
      sourceEvents: events,
      checkpointId: fixture.checkpointId,
      draftBundle: facts.bundle,
    },
    now,
  );
  expect(fork.outcome.accepted).toBe(true);
  expect(computeCanonicalDigest(fork.events)).toBe(fixture.forkEventsDigest);
  expect(computeCanonicalDigest(applyEvents(null, fork.events))).toBe(fixture.forkFactsDigest);
});
