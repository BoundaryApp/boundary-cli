import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ProviderValidator } from '../src/utils/provider-validation';
import { writeEnvFile } from '../src/utils/env';

vi.mock('../src/utils/env', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/env')>('../src/utils/env');
  return {
    ...actual,
    writeEnvFile: vi.fn(),
  };
});

vi.mock('../src/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../src/utils/paths', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/paths')>('../src/utils/paths');
  return {
    ...actual,
    getInfrastructureWorkspaceRoot: vi.fn(() => '/test/project/root'),
  };
});

describe('Vultr region env write (Phase 1 flat workspace)', () => {
  let cacheRoot: string;

  beforeEach(() => {
    vi.clearAllMocks();
    cacheRoot = join(tmpdir(), `vultr-validator-${Date.now()}`);
    mkdirSync(join(cacheRoot, '.cache', 'provider-data'), { recursive: true });
  });

  afterEach(() => {
    if (existsSync(cacheRoot)) {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('writes selected region to workspace .env.vultr (not projects/...)', async () => {
    const validator = new ProviderValidator(cacheRoot);
    const vultrValidator = (validator as any).getValidator('vultr');

    await vultrValidator['writeRegionToEnvFile']('ewr', {
      provider: 'vultr',
      environment: 'dev',
      project: 'any-name',
    });

    expect(writeEnvFile).toHaveBeenCalledWith(
      '/test/project/root/.env.vultr',
      { TF_VAR_vultr_region: 'ewr' },
      true
    );
  });
});
