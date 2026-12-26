import { describe, it, expect, vi } from 'vitest';
import { shutdownHandler } from '../src/utils/shutdown';

function deps(listeners: number) {
  return { close: vi.fn(), exit: vi.fn(), listeners: () => listeners, print: vi.fn() };
}

describe('shutdownHandler', () => {
  it('exits 130 on SIGINT when no command handles it', () => {
    const d = deps(1);
    shutdownHandler('SIGINT', d)();
    expect(d.close).toHaveBeenCalled();
    expect(d.exit).toHaveBeenCalledWith(130);
  });

  it('exits 143 on SIGTERM when no command handles it', () => {
    const d = deps(1);
    shutdownHandler('SIGTERM', d)();
    expect(d.exit).toHaveBeenCalledWith(143);
  });

  it('leaves the signal to a command that registered its own handler', () => {
    const d = deps(2);
    shutdownHandler('SIGINT', d)();
    expect(d.exit).not.toHaveBeenCalled();
    expect(d.close).not.toHaveBeenCalled();
  });
});
