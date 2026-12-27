type FileTask = () => Promise<boolean>;

// One queue per editing scope. A merge depends on the latest replacement
// requested before it, not on the completion order of file reads.
export function createRoleFileQueue(isCurrent: () => boolean) {
  let tail = Promise.resolve();
  let replacementFailed = false;
  return {
    isCurrent,
    enqueue(merge: boolean, run: FileTask, skipped: () => void) {
      const next = tail.then(async () => {
        if (!isCurrent()) return;
        if (merge && replacementFailed) {
          skipped();
          return;
        }
        if (!merge) replacementFailed = true;
        const ok = await run();
        if (!merge) replacementFailed = !ok;
      });
      // A failed batch must not block a later independent user action.
      const done = next.catch(() => {});
      tail = done;
      return next.finally(() => {
        if (tail === done) replacementFailed = false;
      });
    }
  };
}
