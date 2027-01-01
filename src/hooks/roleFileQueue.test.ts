import { expect, it, vi } from 'vitest';
import { createRoleFileQueue } from './roleFileQueue';

it('skips dependent merges until an independent replacement succeeds', async () => {
  const queue = createRoleFileQueue(() => true);
  const skipped = vi.fn();
  const calls: string[] = [];
  const run = (id: string, merge = false) =>
    queue.enqueue(
      merge,
      async () => {
        calls.push(id);
        return id !== 'A';
      },
      skipped
    );
  await Promise.all([run('A'), run('B', true), run('C'), run('D', true)]);
  expect(calls).toEqual(['A', 'C', 'D']);
  expect(skipped).toHaveBeenCalledOnce();
});

it('discards queued reads when their room expires', async () => {
  let active = true;
  const queue = createRoleFileQueue(() => active);
  const merge = vi.fn(async () => true);
  const first = queue.enqueue(
    false,
    async () => {
      active = false;
      return false;
    },
    vi.fn()
  );
  await Promise.all([first, queue.enqueue(true, merge, vi.fn())]);
  expect(merge).not.toHaveBeenCalled();
});

it('allows a new independent merge after a failed batch has drained', async () => {
  const queue = createRoleFileQueue(() => true);
  const merge = vi.fn(async () => true);
  await queue.enqueue(false, async () => false, vi.fn());
  await queue.enqueue(true, merge, vi.fn());
  expect(merge).toHaveBeenCalledOnce();
});
