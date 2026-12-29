import { describe, expect, it } from 'vitest';
import { createDeadlineSnapshots } from './whiteFillBenchSnapshots';

describe('white fill benchmark deadline snapshots', () => {
  it('does not attribute results to earlier time buckets', () => {
    const tracker = createDeadlineSnapshots<string>([1, 3, 5]);
    tracker.observe(450, 20, 'first');
    tracker.observe(1400, 30, 'second');
    tracker.observe(4100, 80, 'third');
    tracker.finish(5000);
    expect(tracker.snapshots).toEqual([
      { targetSec: 1, elapsedMs: 450, layouts: 20, best: 'first' },
      { targetSec: 3, elapsedMs: 1400, layouts: 30, best: 'second' },
      { targetSec: 5, elapsedMs: 4100, layouts: 80, best: 'third' },
    ]);
  });

  it('omits deadlines without an accepted result and retains its actual acceptance time', () => {
    const tracker = createDeadlineSnapshots<string>([1, 2, 3, 4]);
    tracker.observe(1400, 30, 'second');
    tracker.observe(2000, 40, 'second');
    tracker.observe(3000, 50, 'third');
    tracker.observe(4100, 60, 'too late');
    tracker.finish(4000);
    expect(tracker.snapshots).toEqual([
      { targetSec: 2, elapsedMs: 1400, layouts: 40, best: 'second' },
      { targetSec: 3, elapsedMs: 3000, layouts: 50, best: 'third' },
      { targetSec: 4, elapsedMs: 3000, layouts: 50, best: 'third' },
    ]);
  });
});
