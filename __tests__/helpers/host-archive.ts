/** A fake server and provider for host-archive tests: SSH scripts answered by what they contain. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Provider } from '../../src/types/index';
import type { HostIo, HostArchiveOptions } from '../../src/commands/archive-host';
import type { InstanceClient, InstanceDetails } from '../../src/providers/instances';
import type { AddressRecord } from '../../src/providers/cloudflare-records';
import type { MigrationRecord } from '../../src/db/migration-records';
import type { ServerContext } from '../../src/utils/server-ops';
import { MigrationRunLog } from '../../src/utils/migration-log';
import { extractLifecycleMigrateFromConfig } from '../../src/utils/lifecycle-update';

export const INVENTORY = fs.readFileSync(path.join(__dirname, '../fixtures/host-inventory/tidepool.txt'), 'utf8');
export const ADDRESS = '203.0.113.48';
export const INSTANCE_ID = '0c0c0c0c-0000-4000-8000-000000000001';

const VOLUMES: Record<string, { bytes: number; files: number }> = {
  'tidepool-server_production_postgres_data': { bytes: 54525952, files: 1200 },
  'tidepool-server_production_postgres_data_backups': { bytes: 4096, files: 1 },
  'tidepool-server_production_traefik': { bytes: 20480, files: 3 },
};

export function instance(over: Partial<InstanceDetails> = {}): InstanceDetails {
  return {
    provider: 'vultr',
    id: INSTANCE_ID,
    label: 'api.tidepool.example',
    region: 'ewr',
    plan: 'vhp-2c-2gb-amd',
    createdAt: '2023-05-01T00:00:00Z',
    addresses: [ADDRESS],
    volumes: [{ id: 'vol-1', name: 'pgdata', bytes: 10 * 1024 ** 3 }],
    reservedIps: ['203.0.113.7'],
    backups: true,
    ...over,
  };
}

export interface FakeServer {
  io: HostIo;
  scripts: string[];
  calls: string[];
  /** Names of running containers the probe reports. */
  running: string[];
}

export function fakeServer(opts: {
  instances?: Partial<Record<Provider, InstanceDetails[]>>;
  inventory?: string;
  records?: MigrationRecord[];
  terraform?: string[];
  dns?: AddressRecord[] | null;
  deleted?: Set<string>;
  running?: string[];
  managedBy?: string[];
  /** Bytes the whole-filesystem measurement reports for `/`. */
  wholeBytes?: number;
  /** Other paths that exist on the server, e.g. native database folders. */
  paths?: Record<string, { bytes: number; files: number }>;
} = {}): FakeServer {
  const scripts: string[] = [];
  const calls: string[] = [];
  const deleted = opts.deleted ?? new Set<string>();
  const server: FakeServer = { io: undefined as unknown as HostIo, scripts, calls, running: opts.running ?? [] };
  const clients: Partial<Record<Provider, InstanceClient>> = {};
  for (const [p, list] of Object.entries(opts.instances ?? { vultr: [instance()] }) as Array<[Provider, InstanceDetails[]]>) {
    clients[p] = {
      findByAddress: async (a) => list.filter((i) => i.addresses.includes(a)),
      deleteInstance: async (id) => {
        calls.push(`DELETE instance ${id}`);
        deleted.add(id);
      },
      deleteVolume: async (id) => {
        calls.push(`DELETE volume ${id}`);
        deleted.add(id);
      },
      listInstances: async () => [],
      powerOn: async (id) => void calls.push(`POWERON ${id}`),
      powerOff: async (id) => void calls.push(`POWEROFF ${id}`),
    };
  }
  server.io = {
    exec: async (script) => {
      scripts.push(script);
      if (script.includes('instance-v2-id')) return opts.inventory ?? INVENTORY;
      if (script.includes('@@section volumes')) {
        const vols = Object.keys(VOLUMES).map((name) => ({
          Name: name,
          Driver: 'local',
          Mountpoint: `/var/lib/docker/volumes/${name}/_data`,
          Labels: { 'com.docker.compose.project': 'tidepool-server' },
        }));
        return `@@section volumes\n${JSON.stringify(vols)}\n@@section users\n`;
      }
      if (script.startsWith('# native database folders')) {
        return Object.entries(opts.paths ?? {})
          .filter(([p]) => script.includes(`'${p}'`))
          .map(([p, v]) => `size\t${p}\t${v.bytes}\n`)
          .join('');
      }
      if (script.includes('{{json .Labels}}')) return '{"com.docker.compose.project":"tidepool-server"}\n';
      if (script.includes('@@section swarm')) {
        const containers = server.running.map((name, i) => ({
          Id: `${i}`.padStart(12, 'a'),
          Name: `/${name}`,
          Config: { Image: 'img', Labels: {} },
          HostConfig: { RestartPolicy: { Name: 'no' } },
          State: { Status: 'running' },
          Mounts: [],
        }));
        return `@@section docker\nyes\n@@section swarm\ninactive\n@@section containers\n${JSON.stringify(containers)}\n@@section listeners\n@@section runtimes\n@@section curl\nyes\n`;
      }
      if (script.includes("printf 'zstd")) {
        const lines: string[] = [];
        // A whole-filesystem measurement: `/` is a directory of this size.
        if (script.includes('root_dev=$(stat -c %d /)')) lines.push(`/\tdir\t${opts.wholeBytes ?? 3_000_000_000}\t90000`);
        for (const m of script.matchAll(/'(\/[^']+)'/g)) {
          const p = m[1]!;
          const name = /volumes\/([^/]+)\/_data$/.exec(p)?.[1];
          const v = name ? VOLUMES[name] : p === '/home/gitlab/tidepool-server' ? { bytes: 79691776, files: 900 } : opts.paths?.[p];
          lines.push(v ? `${p}\tdir\t${v.bytes}\t${v.files}` : `${p}\tmissing\t0\t0`);
        }
        return `${lines.join('\n')}\nzstd\tyes\nos\tUbuntu 22.04.4 LTS\narch\tx86_64\n`;
      }
      return '';
    },
    clients: () => clients,
    findDnsRecords: async () => (opts.dns === undefined ? [] : opts.dns),
    environmentRecords: async () => opts.records ?? [],
    terraformProviders: async () => opts.terraform ?? [],
    terraformMentions: async () => opts.managedBy ?? [],
    resolve: async (a) => [a],
  };
  return server;
}

export function hostOptions(over: Partial<HostArchiveOptions> = {}): HostArchiveOptions {
  return { environment: 'api', provider: 'vultr', host: `root@${ADDRESS}`, acceptProposed: true, ...over };
}

export function hostContext(options: HostArchiveOptions): ServerContext<HostArchiveOptions> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-archive-'));
  return {
    options,
    command: 'archive',
    project: 'tidepool',
    workspaceRoot: dir,
    workingDir: path.join(dir, '.boundary', 'host', options.environment),
    config: {},
    migrate: extractLifecycleMigrateFromConfig({}),
    host: ADDRESS,
    identity: undefined,
    sshOpts: {},
    envVars: {},
    secretSources: [],
    workdir: undefined,
    appUser: 'root',
    log: MigrationRunLog.create(path.join(dir, 'logs'), 'test', []),
  };
}
