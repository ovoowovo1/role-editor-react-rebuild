import { mkdirSync, writeFileSync } from 'node:fs';
import { createLiveMotionRelay } from '../worker/src/liveMotionRelay.ts';
import { LIVE_BATCH, unpackLiveBatch } from '../src/lib/collab/liveBatch.ts';
import { encodeMotion } from '../src/lib/collab/livePresence.ts';
import * as decoding from 'lib0/decoding';

const duration = 5_000;
const cadence = 33;

function makeClock() {
  let now = 0;
  const events = [];
  return {
    get now() {
      return now;
    },
    schedule(run, delay) {
      const event = { at: now + delay, run, cancelled: false };
      events.push(event);
      return () => {
        event.cancelled = true;
      };
    },
    drain() {
      while (events.length) {
        events.sort((a, b) => b.at - a.at);
        const event = events.pop();
        if (event.cancelled) continue;
        now = event.at;
        event.run();
      }
    }
  };
}

function noise(a, b, c, seed) {
  let hash = Math.imul(a + 11, 73856093) ^ Math.imul(b + 7, 19349663) ^ Math.imul(c + 3, 83492791) ^ Math.imul(seed + 41, 134775813);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32;
}

function scenario(players, windowMs, jitter, phaseSpread, seed) {
  const clock = makeClock();
  const peers = Array.from({ length: players }, (_, socket) => ({ socket, batch: true }));
  const inputs = new Map();
  const latencies = [];
  let frames = 0,
    bytes = 0;
  const relay = createLiveMotionRelay(
    () => peers,
    (recipient, frame) => {
      frames++;
      bytes += frame.byteLength;
      const payloads = frame[0] === LIVE_BATCH ? unpackLiveBatch(frame.subarray(1)) : [frame];
      for (const payload of payloads) {
        const decoder = decoding.createDecoder(payload.subarray(1));
        const client = decoding.readVarUint(decoder);
        const seq = decoding.readVarUint(decoder);
        const arrival = clock.now + 26 + noise(client, seq, recipient, seed) * jitter;
        latencies.push(arrival - inputs.get(client + ':' + seq));
      }
    },
    () => players,
    windowMs,
    clock.schedule
  );
  for (const { socket } of peers) {
    for (let seq = 1; seq * cadence < duration; seq++) {
      const input = seq * cadence + noise(socket, 0, 0, seed) * phaseSpread;
      const frame = encodeMotion(socket, { sequence: seq, cursor: { x: seq, y: socket }, dragPreview: null }, false);
      inputs.set(socket + ':' + seq, input);
      clock.schedule(() => relay.enqueue(socket, frame), input + 26 + noise(socket, seq, 0, seed) * jitter);
    }
  }
  clock.drain();
  latencies.sort((a, b) => a - b);
  return {
    players,
    windowMs,
    jitter,
    phaseSpread,
    seed,
    frames,
    bytes,
    delivered: latencies.length,
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1]
  };
}

const results = [];
for (const players of [4, 8]) {
  for (const [jitter, phaseSpread] of [
    [4, 3],
    [12, 33]
  ]) {
    for (const windowMs of [8, 12, 16]) {
      for (let seed = 0; seed < 9; seed++) results.push(scenario(players, windowMs, jitter, phaseSpread, seed));
    }
  }
}
mkdirSync('reports/collab-receive', { recursive: true });
writeFileSync('reports/collab-receive/relay.json', JSON.stringify({ duration, cadence, results }, null, 2) + '\n');
const median = samples => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const summary = [];
for (const players of [4, 8]) {
  for (const jitter of [4, 12]) {
    for (const windowMs of [8, 12, 16]) {
      const rows = results.filter(row => row.players === players && row.jitter === jitter && row.windowMs === windowMs);
      summary.push({
        players,
        jitter,
        windowMs,
        frames: median(rows.map(row => row.frames)),
        p95Ms: median(rows.map(row => row.p95Ms))
      });
    }
  }
}
console.table(summary);
