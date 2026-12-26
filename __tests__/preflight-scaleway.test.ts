import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/utils/paths', async (orig) => ({
  ...(await orig<typeof import('../src/utils/paths')>()),
  getInfrastructureWorkspaceRoot: () => '/tmp/preflight-scaleway',
}));

import { PreflightManager } from '../src/commands/preflight';

async function scalewayCheck(compute: Record<string, unknown>) {
  const manager = new PreflightManager() as any;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await manager.validateScalewayConfig({ infrastructure: { compute } });
  return { results: manager.results as { name: string; passed: boolean; message: string }[], passed: manager.allChecksPassed };
}

describe('Scaleway preflight config check', () => {
  it('passes with vcpus and ram_gb and names the server type they map to', async () => {
    const { results, passed } = await scalewayCheck({ vcpus: 2, ram_gb: 4 });
    expect(passed).toBe(true);
    expect(results).toEqual([expect.objectContaining({ passed: true, message: expect.stringContaining('PLAY2-NANO') })]);
  });

  it('fails without vcpus and ram_gb', async () => {
    const { results, passed } = await scalewayCheck({});
    expect(passed).toBe(false);
    expect(results[0]!.message).toMatch(/vcpus/i);
  });
});
