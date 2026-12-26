import { describe, it, expect, vi, afterEach } from 'vitest';
import { throttle } from '../src/utils/run-events';

afterEach(() => vi.useRealTimers());

describe('throttle', () => {
  it('calls at most once per interval and flushes the last skipped call', () => {
    vi.useFakeTimers();
    const seen: number[] = [];
    const t = throttle((n: number) => seen.push(n), 2000);
    t(1);
    t(2);
    t(3);
    expect(seen).toEqual([1]);
    vi.advanceTimersByTime(2000);
    t(4);
    expect(seen).toEqual([1, 4]);
    t(5);
    t.flush();
    expect(seen).toEqual([1, 4, 5]);
    t.flush();
    expect(seen).toEqual([1, 4, 5]);
  });
});
