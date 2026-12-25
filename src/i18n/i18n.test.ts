import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocale, setLocale, subscribeLocale, toggleLocale } from './index';
import { en } from './en';
import { zhTW } from './zh-TW';

afterEach(() => {
  setLocale('zh-TW');
});

describe('translations', () => {
  it('keeps English and Traditional Chinese key sets in sync', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhTW).sort());
  });

  it('does not leak CJK copy into the English locale', () => {
    const mixedEntries = Object.entries(en).filter(([, value]) => /[\u3400-\u9fff]/u.test(value));
    expect(mixedEntries).toEqual([]);
  });

  it('notifies subscribers when switching locales', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLocale(listener);
    expect(getLocale()).toBe('zh-TW');

    expect(toggleLocale()).toBe('en');
    expect(getLocale()).toBe('en');
    expect(listener).toHaveBeenCalledTimes(1);

    setLocale('en'); // no-op when unchanged
    expect(listener).toHaveBeenCalledTimes(1);

    expect(toggleLocale()).toBe('zh-TW');
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
