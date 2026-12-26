import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { generateTerraformVars } from '../src/commands/destroy';

const KEYS = ['TF_VAR_scaleway_region', 'TF_VAR_scaleway_zone'];

describe('destroy terraform.tfvars for Scaleway', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('writes scaleway_zone as <region>-1 when only the region is set, since the variable has no default', () => {
    process.env['TF_VAR_scaleway_region'] = 'fr-par';
    delete process.env['TF_VAR_scaleway_zone'];
    expect(generateTerraformVars('p', 'e', 'scaleway')).toContain('scaleway_zone = "fr-par-1"');
  });

  it('writes the configured zone', () => {
    process.env['TF_VAR_scaleway_region'] = 'nl-ams';
    process.env['TF_VAR_scaleway_zone'] = 'nl-ams-2';
    expect(generateTerraformVars('p', 'e', 'scaleway')).toContain('scaleway_zone = "nl-ams-2"');
  });
});
