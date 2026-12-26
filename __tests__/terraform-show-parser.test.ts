import { describe, it, expect } from 'vitest';
import { extractResourceIdsFromTerraformShowJson } from '../src/utils/terraform-show-parser';

describe('terraform-show-parser', () => {
  it('extracts managed resource ids from terraform show -json shape', () => {
    const json = {
      values: {
        root_module: {
          resources: [
            {
              address: 'hcloud_server.instance',
              mode: 'managed',
              type: 'hcloud_server',
              name: 'instance',
              values: { id: 12345, name: 'test' }
            },
            {
              address: 'data.hcloud_image.ubuntu',
              mode: 'data',
              type: 'hcloud_image',
              name: 'ubuntu',
              values: { id: 161547269 }
            }
          ]
        }
      }
    };
    const ids = extractResourceIdsFromTerraformShowJson(json);
    expect(ids).toContainEqual({ address: 'hcloud_server.instance', id: '12345' });
    expect(ids.find((x) => x.address.includes('data.'))).toBeUndefined();
  });
});
