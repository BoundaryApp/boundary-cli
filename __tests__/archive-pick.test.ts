import { describe, it, expect } from 'vitest';
import { pickerRows, environmentNameFromLabel, findInstance, pickerChoiceLine } from '../src/commands/archive-pick';
import type { InstanceSummary } from '../src/providers/instances';

const inst = (over: Partial<InstanceSummary> = {}): InstanceSummary => ({
  provider: 'vultr',
  id: 'v1',
  label: 'web',
  region: 'ewr',
  plan: 'vc2-1c-1gb',
  createdAt: '2024-03-01T12:00:00Z',
  addresses: ['192.0.2.1'],
  state: 'running',
  providerState: 'running',
  ...over,
});

describe('environmentNameFromLabel', () => {
  it('turns a label into an environment name', () => {
    expect(environmentNameFromLabel('api.tidepool.example')).toBe('api-tidepool-example');
    expect(environmentNameFromLabel('Filter_RSS  s-1vcpu')).toBe('filter-rss-s-1vcpu');
    expect(environmentNameFromLabel('tidepool-os-a1b2c3d4e5')).toBe('tidepool-os-a1b2c3d4e5');
    expect(environmentNameFromLabel('...')).toBe('');
  });
  it('gives the same name on every run', () => {
    expect(environmentNameFromLabel('API.tidepool.example')).toBe(environmentNameFromLabel('API.tidepool.example'));
  });
});

describe('findInstance', () => {
  const a = inst({ id: 'v1', label: 'web' });
  const b = inst({ id: 'v2', label: 'web' });
  const c = inst({ id: 'v3', label: 'v1' });
  it('refuses a label two instances share and lists both IDs', () => {
    expect(() => findInstance([a, b], 'web')).toThrow(/web.*matches 2 instances.*v1.*v2/s);
  });
  it('prefers an exact ID over a label', () => {
    expect(findInstance([a, c], 'v1').id).toBe('v1');
  });
  it('finds by label', () => {
    expect(findInstance([a, c], 'web').id).toBe('v1');
  });
  it('refuses an unknown label', () => {
    expect(() => findInstance([a], 'nope')).toThrow(/No instance.*nope/);
  });
});

describe('pickerRows', () => {
  const none = { terraformMentions: () => [], archived: new Map<string, string>() };
  it('keeps running and stopped instances pickable', () => {
    const rows = pickerRows([inst({ id: 'r' }), inst({ id: 's', state: 'stopped', providerState: 'stopped' })], none);
    expect(rows.map((r) => r.disabled)).toEqual([null, null]);
  });
  it('disables instances in Terraform state, archived, in another state, or without an address', () => {
    const rows = pickerRows(
      [
        inst({ id: 'tf' }),
        inst({ id: 'ar' }),
        inst({ id: 'mig', state: 'other', providerState: 'migrating' }),
        inst({ id: 'noip', addresses: [] }),
      ],
      { terraformMentions: (id) => (id === 'tf' ? ['production/vultr'] : []), archived: new Map([['ar', 'arch-9']]) }
    );
    expect(rows.map((r) => r.disabled)).toEqual([
      'deployed by Boundary as production; use boundary-cli archive production vultr',
      'archived as arch-9',
      'migrating',
      'no public address',
    ]);
  });
  it('keeps a stopped instance with no address pickable, since it gets one on power-on', () => {
    const rows = pickerRows([inst({ provider: 'scaleway', id: 'fr-par-1/s1', state: 'stopped', providerState: 'stopped', addresses: [] })], none);
    expect(rows[0]!.disabled).toBeNull();
  });
  it('uses the bare Scaleway ID for the Terraform check', () => {
    const seen: string[] = [];
    pickerRows([inst({ provider: 'scaleway', id: 'fr-par-1/abc' })], { terraformMentions: (id) => (seen.push(id), []), archived: new Map() });
    expect(seen).toEqual(['abc']);
  });
});

describe('pickerChoiceLine', () => {
  it('shows label, ID, region, plan, state, address and date', () => {
    const line = pickerChoiceLine({ instance: inst(), disabled: null });
    for (const part of ['web', 'v1', 'ewr', 'vc2-1c-1gb', 'running', '192.0.2.1', '2024-03-01']) expect(line).toContain(part);
    expect(line).not.toContain('12:00');
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { archiveMode, environmentExists } from '../src/commands/archive-pick';

describe('archiveMode', () => {
  const none = () => false;
  it('reads a provider alone as picking', () => {
    expect(archiveMode({ first: 'vultr', second: undefined, host: false, pick: false, environmentExists: none })).toEqual({ kind: 'pick', provider: 'vultr' });
    expect(archiveMode({ first: 'do', second: undefined, host: false, pick: false, environmentExists: none })).toEqual({ kind: 'pick', provider: 'digitalocean' });
  });
  it('reads a provider followed by another argument as an environment', () => {
    expect(archiveMode({ first: 'vultr', second: 'hetzner', host: false, pick: false, environmentExists: none })).toEqual({ kind: 'environment' });
  });
  it('reads anything with --host as an environment', () => {
    expect(archiveMode({ first: 'vultr', second: undefined, host: true, pick: false, environmentExists: none })).toEqual({ kind: 'environment' });
  });
  it('reads a non-provider name as an environment', () => {
    expect(archiveMode({ first: 'production', second: undefined, host: false, pick: false, environmentExists: none })).toEqual({ kind: 'environment' });
  });
  it('refuses a provider name that is also an environment, naming both commands', () => {
    const r = archiveMode({ first: 'vultr', second: undefined, host: false, pick: false, environmentExists: (n) => n === 'vultr' });
    expect(r.kind).toBe('refuse');
    if (r.kind === 'refuse') {
      expect(r.message).toContain('boundary-cli archive vultr <provider>');
      expect(r.message).toContain('boundary-cli archive vultr --pick');
    }
  });
  it('picks with --pick even when an environment has the name', () => {
    expect(archiveMode({ first: 'vultr', second: undefined, host: false, pick: true, environmentExists: () => true })).toEqual({ kind: 'pick', provider: 'vultr' });
  });
  it('refuses a provider the picker does not cover, naming the ones it does', () => {
    for (const p of ['oci', 'aws']) {
      const r = archiveMode({ first: p, second: undefined, host: false, pick: false, environmentExists: none });
      expect(r).toMatchObject({ kind: 'refuse' });
      if (r.kind === 'refuse') expect(r.message).toMatch(/Picking an instance works on vultr, hetzner, digitalocean, scaleway/);
    }
  });
  it('refuses --pick with a name that is not a provider', () => {
    expect(() => archiveMode({ first: 'production', second: undefined, host: false, pick: true, environmentExists: none })).toThrow(/Unknown provider/);
  });
});

describe('environmentExists', () => {
  const setup = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-env-'));
    const boundary = path.join(root, '.boundary');
    fs.mkdirSync(boundary);
    return { root, boundary };
  };
  it('finds an environment with Terraform state that has resources', () => {
    const { root, boundary } = setup();
    fs.mkdirSync(path.join(boundary, 'vultr', 'hetzner'), { recursive: true });
    fs.writeFileSync(path.join(boundary, 'vultr', 'hetzner', 'terraform.tfstate'), JSON.stringify({ resources: [{}] }));
    expect(environmentExists(root, boundary, 'vultr')).toBe(true);
  });
  it('ignores Terraform state with no resources', () => {
    const { root, boundary } = setup();
    fs.mkdirSync(path.join(boundary, 'vultr', 'hetzner'), { recursive: true });
    fs.writeFileSync(path.join(boundary, 'vultr', 'hetzner', 'terraform.tfstate'), JSON.stringify({ resources: [] }));
    expect(environmentExists(root, boundary, 'vultr')).toBe(false);
  });
  it('finds an environment with its own infra file', () => {
    const { root, boundary } = setup();
    fs.writeFileSync(path.join(root, 'infra.vultr.json'), '{}');
    expect(environmentExists(root, boundary, 'vultr')).toBe(true);
  });
  it('is false with neither', () => {
    const { root, boundary } = setup();
    expect(environmentExists(root, boundary, 'vultr')).toBe(false);
  });
});

import { PICK_PROVIDERS } from '../src/commands/archive-pick';
import { HOST_PROVIDERS } from '../src/commands/archive-host';

it('picks at exactly the providers host archive covers', () => {
  expect(PICK_PROVIDERS).toEqual(HOST_PROVIDERS);
});

import { pickMode } from '../src/commands/archive-pick';

describe('pickMode for destroy', () => {
  const base = { command: 'destroy' as const, host: false, pick: false, environmentExists: () => false };
  it('pickMode for destroy names destroy in the clash refusal', () => {
    const m = pickMode({ ...base, first: 'vultr', second: undefined, environmentExists: () => true });
    expect(m.kind).toBe('refuse');
    const message = (m as { message: string }).message;
    expect(message).toContain('boundary-cli destroy vultr <provider>');
    expect(message).toContain('boundary-cli destroy vultr --pick');
  });
  it('pickMode for destroy reads a provider and an environment as the Terraform form', () => {
    expect(pickMode({ ...base, first: 'production', second: 'vultr' })).toEqual({ kind: 'environment' });
    expect(pickMode({ ...base, first: 'vultr', second: 'production' })).toEqual({ kind: 'environment' });
    expect(pickMode({ ...base, first: 'vultr', second: undefined })).toEqual({ kind: 'pick', provider: 'vultr' });
  });
});

describe('pickerRows for destroy', () => {
  const ctx = { terraformMentions: (id: string) => (id === 'tf' ? ['prod/vultr'] : []), archived: new Map([['ar', 'arch-9']]), command: 'destroy' as const };
  it('pickerRows for destroy keeps archived and address-less running instances pickable', () => {
    const rows = pickerRows([inst({ id: 'ar' }), inst({ id: 'noip', addresses: [] })], ctx);
    expect(rows.map((r) => r.disabled)).toEqual([null, null]);
  });
  it('pickerRows for destroy points a Terraform instance at destroy <env> <provider>', () => {
    expect(pickerRows([inst({ id: 'tf' })], ctx)[0]!.disabled).toBe('deployed by Boundary as prod; use boundary-cli destroy prod vultr');
  });
  it('pickerRows for destroy still disables a state other than running or stopped', () => {
    expect(pickerRows([inst({ id: 'm', state: 'other', providerState: 'resizing' })], ctx)[0]!.disabled).toBe('resizing');
  });
});

import { snapshotOptionError } from '../src/commands/archive-pick';

describe('snapshotOptionError', () => {
  it('accepts a snapshot run and a plain run', () => {
    expect(snapshotOptionError({ snapshot: true, wholeFilesystem: true, createInstance: true }, true)).toBeNull();
    expect(snapshotOptionError({ snapshot: 'old-box', deleteSnapshot: true, allowOutbound: true }, true)).toBeNull();
    expect(snapshotOptionError({ instance: 'web-1', destroy: true }, true)).toBeNull();
    expect(snapshotOptionError({}, false)).toBeNull();
  });
  it('treats --snapshot with a value as a snapshot run', () => {
    expect(snapshotOptionError({ snapshot: 'old-box' }, true)).toBeNull();
    expect(snapshotOptionError({ snapshot: 'old-box', destroy: true }, true)).toBe("--destroy doesn't apply with --snapshot.");
    expect(snapshotOptionError({ snapshot: 'old-box' }, false)).toBe('--snapshot only applies when archiving a snapshot (boundary-cli archive <provider> --snapshot).');
  });
  it.each([
    ['wholeFilesystem', '--whole-filesystem'],
    ['createInstance', '--create-instance'],
    ['deleteSnapshot', '--delete-snapshot'],
    ['allowOutbound', '--allow-outbound'],
    ['snapshot', '--snapshot'],
  ])('refuses %s outside a snapshot run', (key, flag) => {
    const message = `${flag} only applies when archiving a snapshot (boundary-cli archive <provider> --snapshot).`;
    expect(snapshotOptionError({ [key]: true }, false)).toBe(message);
    // Picking an instance counts as outside, unless --snapshot is given.
    if (key !== 'snapshot') expect(snapshotOptionError({ [key]: true }, true)).toBe(message);
  });
  it.each([
    ['resume', '--resume'],
    ['list', '--list'],
    ['cleanup', '--cleanup'],
    ['delete', '--delete'],
    ['forget', '--forget'],
    ['destroy', '--destroy'],
    ['destroyVolumes', '--destroy-volumes'],
    ['skipSnapshot', '--skip-snapshot'],
    ['instance', '--instance'],
    ['powerOn', '--power-on'],
  ])('refuses %s with --snapshot', (key, flag) => {
    expect(snapshotOptionError({ snapshot: true, [key]: key === 'delete' || key === 'instance' ? 'x' : true }, true)).toBe(
      `${flag} doesn't apply with --snapshot.`
    );
  });
});
