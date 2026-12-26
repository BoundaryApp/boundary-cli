import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { wantedInstanceType, stateInstanceType, pendingResize, scalewayServerType } from '../src/utils/instance-types';

const config = (vcpus: number, ram_gb: number) => ({ infrastructure: { compute: { vcpus, ram_gb } } });

function state(type: string, attribute: string, value: string) {
  return {
    version: 4,
    resources: [
      { mode: 'data', type, name: 'instance', instances: [{ attributes: { [attribute]: 'not-this' } }] },
      { mode: 'managed', type: 'cloudflare_dns_record', name: 'dns_records', instances: [] },
      { mode: 'managed', type, name: 'instance', instances: [{ attributes: { [attribute]: value } }] },
    ],
  };
}

describe('wantedInstanceType', () => {
  it('uses the same mapping as the generator', () => {
    expect(wantedInstanceType('vultr', config(2, 4))).toBe('vc2-2c-4gb');
    expect(wantedInstanceType('hetzner', config(2, 4))).toBe('cx23');
    expect(wantedInstanceType('digitalocean', config(2, 4))).toBe('s-2vcpu-4gb');
    expect(wantedInstanceType('scaleway', config(2, 4))).toBe('PLAY2-NANO');
  });

  it('returns null without a size, for unknown providers, and when no plan fits', () => {
    expect(wantedInstanceType('vultr', {})).toBeNull();
    expect(wantedInstanceType('oci', config(2, 4))).toBeNull();
    expect(wantedInstanceType('vultr', config(64, 512))).toBeNull();
  });
});

describe('scalewayServerType', () => {
  it.each([
    [1, 1, 'PLAY2-PICO'], [1, 2, 'PLAY2-PICO'], [1, 4, 'PLAY2-NANO'], [2, 4, 'PLAY2-NANO'],
    [2, 8, 'PLAY2-MICRO'], [4, 8, 'PLAY2-MICRO'], [4, 16, 'PRO2-XS'], [8, 32, 'PRO2-S'],
    [16, 64, 'PRO2-M'], [32, 128, 'PRO2-L'], [64, 256, 'PRO2-L'],
  ])('scalewayServerType(%i, %i) is %s', (v, r, t) => expect(scalewayServerType(v, r)).toBe(t));
});

describe('stateInstanceType and pendingResize', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'instance-types-'));
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  it('reads the managed instance from terraform.tfstate', async () => {
    await fs.writeJson(path.join(dir, 'terraform.tfstate'), state('vultr_instance', 'plan', 'vc2-1c-2gb'));
    expect(await stateInstanceType('vultr', dir)).toBe('vc2-1c-2gb');
    await fs.writeJson(path.join(dir, 'terraform.tfstate'), state('hcloud_server', 'server_type', 'cx23'));
    expect(await stateInstanceType('hetzner', dir)).toBe('cx23');
  });

  it('reads the type from scaleway state', async () => {
    await fs.writeJson(path.join(dir, 'terraform.tfstate'), state('scaleway_instance_server', 'type', 'PLAY2-NANO'));
    expect(await stateInstanceType('scaleway', dir)).toBe('PLAY2-NANO');
  });

  it('returns null without a state file or an instance in it', async () => {
    expect(await stateInstanceType('vultr', dir)).toBeNull();
    await fs.writeJson(path.join(dir, 'terraform.tfstate'), { version: 4, resources: [] });
    expect(await stateInstanceType('vultr', dir)).toBeNull();
    await fs.writeFile(path.join(dir, 'terraform.tfstate'), 'not json');
    expect(await stateInstanceType('vultr', dir)).toBeNull();
  });

  it('reports a resize only when the state and the config differ', async () => {
    await fs.writeJson(path.join(dir, 'terraform.tfstate'), state('vultr_instance', 'plan', 'vc2-1c-2gb'));
    expect(await pendingResize('vultr', config(2, 4), dir)).toEqual({ current: 'vc2-1c-2gb', wanted: 'vc2-2c-4gb' });
    expect(await pendingResize('vultr', config(1, 2), dir)).toBeNull();
    expect(await pendingResize('vultr', {}, dir)).toBeNull();
  });
});
