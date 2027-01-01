// Bundle with esbuild for node. Uses no editor assets or third-party runtime.
import assert from 'node:assert/strict';
import { PreviewGate, previewProof } from '../src/lib/conversion/black-fill-v2/previewProof.ts';
import { startBlackFillV2 } from '../src/lib/conversion/blackAreaFillWorkerClient.ts';
import { insertionSlots, neighborhoodSize, rebuildNeighborhood } from '../src/lib/conversion/black-fill-v2/neighborhood.ts';
import { composite } from '../src/lib/conversion/black-fill-v2/compositor.ts';
import { microPose, screenChange } from '../src/lib/conversion/black-fill-v2/guardedNeighborhood.ts';
import { lossless } from '../src/lib/conversion/black-fill-v2/qualityValidator.ts';

const grid = { width: 40, height: 40, step: 0.1, zone: new Uint8Array(1600).fill(1) };
function fixture(coveredRatio, offset = 0, count = 10) {
  const mask = new Uint8Array(1600);
  mask[95] = mask[96] = 1;
  if (offset) mask.fill(8, offset, offset + 11);
  const result = {
    decorations: Array(count).fill({}),
    coveredRatio,
    spillSamples: 0,
    leakSamples: 0,
    largestLeakArea: 0,
    backgroundLoss: 0,
    exposedSamples: 0,
    visibleColorSamples: offset ? 11 : 0
  };
  const v = { grid, mask, result };
  return { ...v, proof: previewProof(v) };
}
const gate = new PreviewGate(40);
function submit(v) {
  return gate.publish(v.result, v.proof);
}
assert(submit(fixture(0.8, 201)));
assert(submit(fixture(0.81, 321)));
assert(!submit(fixture(0.85, 201)), 'revived line');
assert(!submit(fixture(0.9, 321, 41)), 'over cap');
assert(!submit(fixture(0.7)), 'coverage regression');
const leak = fixture(0.95);
leak.result.exposedSamples = 1;
assert(!submit(leak));
assert(submit(fixture(0.84)));
assert(!submit(fixture(0.87, 521)), 'new line');
for (const i of [95, 96])
  for (const flag of [0, 1, 2, 4, 8, 12]) {
    const before = fixture(0.8),
      after = fixture(0.85, 0, 9);
    after.mask[i] = flag;
    const check = new PreviewGate(40);
    check.publish(before.result, before.proof);
    assert.equal(check.publish(after.result, previewProof(after)), lossless(before, after));
  }
assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(neighborhoodSize), [1, 2, 3, 5, 7, 10, 10, 10]);
assert.deepEqual(insertionSlots([false, true, false, true], 0), [0, 1, 2, 3, 4]);

// Only the middle slot masks both coloured cores. Empty hulls are deliberate:
// test ordering of existing layers, without introducing geometric mutations.
const black = [0, 0, 0, 255],
  red = [255, 0, 0, 255],
  empty = [0, 0, 0, 0];
function strip(left, right) {
  return {
    m: { width: 2, height: 1, originX: 0, originY: 0, rgba: Uint8Array.from([...left, ...right]), hull: [] },
    x: 0,
    y: 0,
    sx: 1,
    sy: 1,
    cos: 1,
    sin: 0,
    deg: 0
  };
}
const tiny = { width: 2, height: 1, x: 0, y: 0, zone: Uint8Array.of(1, 1), total: 2, step: 1 };
const lower = strip(red, black),
  insert = strip(black, red),
  upper = strip(empty, black);
const painted = poses => Array.from(composite(poses, tiny));
assert.deepEqual(painted([insert, lower, upper]), [...red, ...black]);
assert.deepEqual(painted([lower, insert, upper]), [...black, ...black]);
assert.deepEqual(painted([lower, upper, insert]), [...black, ...red]);
let found = false;
for (let seed = 1; seed <= 30 && !found; seed++) {
  await rebuildNeighborhood(
    [insert, lower, upper],
    { grid: tiny, outline: [], range: 0 },
    [insert.m],
    32,
    () => undefined,
    seed,
    1,
    async (poses, changed, middle) => {
      found = middle && changed === 1 && poses[1] === insert && painted(poses).join() === black.concat(black).join();
      return found;
    }
  );
}
assert(found, 'beam must be able to recover the middle slot');
const material = { ...insert.m, core: { x: 1, y: 0.5 } };
const rotated = { ...insert, m: material, deg: 90, sin: 1, cos: 0 };
assert.equal(microPose(rotated, 0, 0, 1, 1, 0).deg, 90);
assert.equal(microPose(rotated, 0, 0, 1, 1, -0.5).deg, 89.5);
assert.equal(Math.abs(microPose(rotated, 0, 0, 1, 1, 0).x), 0);
const d = { black: 100, visible: 5, leak: 2, loss: 0.1, exposed: 4 };
for (const [change, expected] of [
  [{}, 'neutral'],
  [{ black: 99 }, 'coverage'],
  [{ black: 110, leak: 3 }, 'colour'],
  [{ visible: 6 }, 'visible'],
  [{ loss: 0.2 }, 'visible'],
  [{ exposed: 5 }, 'visible'],
  [{ visible: 4 }, 'eligible'],
  [{ black: 101 }, 'eligible']
])
  assert.equal(screenChange(d, { ...d, ...change }), expected);
assert.equal(screenChange(d, null), 'spill');

const workers = [];
class FakeWorker {
  constructor() {
    workers.push(this);
  }
  postMessage(request) {
    this.request = request;
  }
  terminate() {
    this.stopped = true;
  }
  send(v) {
    this.onmessage({ data: { type: 'progress', progress: { best: v.result }, proof: v.proof } });
  }
}
globalThis.Worker = FakeWorker;
const request = {
  experimentalV56: true,
  options: { targetCoverage: 0.99, maxLayerCount: 40 },
  atlas: { rgba: new Uint8Array(4) }
};
const seen = [];
const launch = () =>
  startBlackFillV2(
    request,
    p => seen.push(p.best),
    e => assert.fail(String(e))
  );
const old = launch();
workers[0].send(fixture(0.74, 201));
old.cancel();
const session = launch();
workers[1].send(fixture(0.98));
assert.equal(seen.length, 1);
assert.equal(old.stopAndApply(), null);
const main = workers[2];
main.send(fixture(0.75, 201));
const repair = workers[3];
assert.equal(repair.request.mode, 'repair');
assert.equal(repair.request.experimentalV56, true);
main.send(fixture(0.8, 321));
assert(repair.stopped);
repair.send(fixture(0.99));
const current = workers[4],
  best = fixture(0.85);
current.send(best);
main.send(fixture(0.92, 201));
assert.equal(seen.at(-1), best.result);
main.onmessage({ data: { type: 'done', result: fixture(0.99, 201).result } });
assert.equal(session.stopAndApply(), best.result);
assert.equal(session.stopAndApply(), null);
assert(workers.every(w => w.stopped));
console.log('PASS: line history, cap, exposure, coverage, lossless proof, slots, 1–10, cancel, stale, restart, stop/apply');
