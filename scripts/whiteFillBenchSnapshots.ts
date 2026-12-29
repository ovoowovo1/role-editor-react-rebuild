/** Capture the last accepted result known at each deadline, never a result
 * published after that deadline. The final solver result is separately timed. */
export function createDeadlineSnapshots<T>(deadlinesSec: readonly number[]) {
  let next = 0;
  let accepted: { best: T; elapsedMs: number } | undefined;
  let layouts = 0;
  const snapshots: { targetSec: number; elapsedMs: number; layouts: number; best: T }[] = [];

  function flush(elapsedMs: number, inclusive: boolean) {
    while (next < deadlinesSec.length) {
      const targetSec = deadlinesSec[next];
      const deadlineMs = targetSec * 1000;
      if (deadlineMs > elapsedMs || (!inclusive && deadlineMs === elapsedMs)) break;
      next++;
      if (accepted) snapshots.push({ targetSec, ...accepted, layouts });
    }
  }

  return {
    snapshots,
    observe(elapsedMs: number, nextLayouts: number, best?: T | null) {
      flush(elapsedMs, false);
      layouts = nextLayouts;
      if (best && accepted?.best !== best) accepted = { best, elapsedMs };
      flush(elapsedMs, true);
    },
    finish(deadlineMs: number) {
      flush(deadlineMs, true);
    }
  };
}
