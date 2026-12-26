import chalk from 'chalk';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { createGzip } from 'zlib';
import type { ShipImageStep } from './lifecycle-update';
import { LifecycleUpdateError, lastOutputLine } from './lifecycle-update';
import { localSpawn, localExec, localSpawnStdout } from './local-exec';
import { sshExec, sshSpawnWithInput, type SshRemoteOptions } from './ssh-remote';
import { loadDockerIgnore } from './dockerignore';
import { findSecretsInBuildContext } from './build-context-check';

export type ShipMethod = 'save-load' | 'pussh';

type ShipImageBuild = Exclude<NonNullable<ShipImageStep['build']>, true>;

/** Remote command that receives a gzipped `docker save` stream. */
export const REMOTE_LOAD_COMMAND = 'gzip -dc | docker load';

/** `os/arch` from a platform string, dropping any variant (e.g. "linux/arm/v7" → "linux/arm"). */
export function platformOsArch(platform: string): string {
  return platform.trim().split('/').slice(0, 2).join('/');
}

export function platformsMatch(a: string, b: string): boolean {
  return platformOsArch(a) === platformOsArch(b);
}

function buildOptions(step: ShipImageStep): ShipImageBuild {
  return step.build === true ? {} : (step.build ?? {});
}

/** Args for `docker build` that produce a single-platform image in the local image store. */
export function buildDockerBuildArgs(step: ShipImageStep, platform: string): string[] {
  const build = buildOptions(step);
  const args = ['build', '--platform', platform, '--load', '-t', step.image];
  if (build.dockerfile) {
    args.push('-f', build.dockerfile);
  }
  if (build.target) {
    args.push('--target', build.target);
  }
  for (const [key, value] of Object.entries(build.args ?? {})) {
    args.push('--build-arg', `${key}=${value}`);
  }
  args.push(build.context ?? '.');
  return args;
}

/** Args for `docker pussh` (unregistry): pushes only missing layers over SSH. */
export function buildPusshArgs(params: {
  image: string;
  host: string;
  user: string;
  identity?: string | undefined;
}): string[] {
  const args = ['pussh'];
  if (params.identity) {
    args.push('-i', params.identity);
  }
  args.push(params.image, `${params.user}@${params.host}`);
  return args;
}

/**
 * Whether the `pussh` CLI plugin is installed. `docker <anything> --help`
 * exits 0 even for unknown subcommands, so read the plugin list instead.
 */
export async function isPusshAvailable(): Promise<boolean> {
  try {
    const out = await localExec('docker', [
      'info',
      '--format',
      '{{range .ClientInfo.Plugins}}{{.Name}} {{end}}',
    ]);
    return out.split(/\s+/).includes('pussh');
  } catch {
    return false;
  }
}

export async function resolveShipMethod(step: ShipImageStep): Promise<ShipMethod> {
  const method = step.method ?? 'auto';
  if (method !== 'auto') {
    return method;
  }
  return (await isPusshAvailable()) ? 'pussh' : 'save-load';
}

/** Ask the server's Docker daemon for its platform, e.g. "linux/amd64". */
export async function probeRemotePlatform(
  host: string,
  user: string,
  sshOpts: SshRemoteOptions
): Promise<string> {
  let out: string;
  try {
    out = await sshExec(
      host,
      user,
      `docker version --format '{{.Server.Os}}/{{.Server.Arch}}'`,
      sshOpts
    );
  } catch (err) {
    throw new LifecycleUpdateError(
      `Could not query Docker on ${user}@${host} (is Docker installed and is ${user} in the docker group?): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  const platform = lastOutputLine(out);
  if (!/^[a-z0-9]+\/[a-z0-9]+$/i.test(platform)) {
    throw new LifecycleUpdateError(
      `Unexpected Docker platform from ${user}@${host}: "${platform}". Set "platform" on the ship-image step.`
    );
  }
  return platform;
}

async function inspectLocalImagePlatform(image: string): Promise<string> {
  try {
    const out = await localExec('docker', [
      'image',
      'inspect',
      '--format',
      '{{.Os}}/{{.Architecture}}',
      image,
    ]);
    return out.trim();
  } catch {
    throw new LifecycleUpdateError(
      `Local image ${image} not found. Add "build" to the ship-image step or build it first.`
    );
  }
}

export interface BuildSource {
  /** Directory `docker build` runs in; context/dockerfile resolve against it. */
  cwd: string;
  /** e.g. "working tree" or "git origin/main (1a2b3c4)". */
  description: string;
  cleanup: () => Promise<void>;
}

/**
 * Directory to build from. For `from: "git"`, export the ref with
 * `git archive` into a temp dir, keeping the workspace's position inside
 * the repo so relative context/dockerfile paths still apply.
 */
export async function prepareBuildSource(
  step: ShipImageStep,
  workspaceRoot: string
): Promise<BuildSource> {
  const build = buildOptions(step);
  if (build.from !== 'git') {
    return { cwd: workspaceRoot, description: 'working tree', cleanup: async () => undefined };
  }

  const git = async (...args: string[]) =>
    (await localExec('git', ['-C', workspaceRoot, ...args])).trim();

  const ref = build.ref ?? 'HEAD';
  let topLevel: string;
  let prefix: string;
  let commit: string;
  try {
    topLevel = await git('rev-parse', '--show-toplevel');
    prefix = await git('rev-parse', '--show-prefix');
    commit = await git('rev-parse', '--verify', `${ref}^{commit}`);
  } catch (err) {
    throw new LifecycleUpdateError(
      `build.from "git" could not resolve ref "${ref}" in ${workspaceRoot}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const dirty = await git('status', '--porcelain', '--untracked-files=no');
  if (dirty) {
    console.log(
      chalk.yellow(`  Note: uncommitted changes are not included (building ${ref} as committed)`)
    );
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-build-'));
  const cleanup = () => fs.remove(tmp);
  try {
    const tarPath = path.join(tmp, 'source.tar');
    const srcDir = path.join(tmp, 'src');
    await fs.ensureDir(srcDir);
    await localSpawn('git', ['-C', topLevel, 'archive', '--format=tar', `--output=${tarPath}`, commit]);
    await localSpawn('tar', ['-xf', tarPath, '-C', srcDir]);
    await fs.remove(tarPath);
    return {
      cwd: path.join(srcDir, prefix),
      description: `git ${ref} (${commit.slice(0, 12)})`,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Refuse to build when the context would include boundary's own secrets
 * (env files, .boundary/ state, Terraform vars/state, PEM keys,
 * initialization.files sources) after applying .dockerignore.
 */
export async function assertBuildContextClean(params: {
  step: ShipImageStep;
  sourceDir: string;
  /** initialization.files sources, relative to the workspace root. */
  secretSources?: string[] | undefined;
}): Promise<void> {
  const build = buildOptions(params.step);
  const contextDir = path.resolve(params.sourceDir, build.context ?? '.');
  const dockerfilePath = build.dockerfile
    ? path.resolve(params.sourceDir, build.dockerfile)
    : path.join(contextDir, 'Dockerfile');

  if (!(await fs.pathExists(contextDir))) {
    throw new LifecycleUpdateError(`Build context not found: ${build.context ?? '.'}`);
  }

  const { ignore, source } = await loadDockerIgnore(contextDir, dockerfilePath);
  const found = await findSecretsInBuildContext({
    contextDir,
    ignore,
    extraSecretPaths: (params.secretSources ?? []).map((rel) => path.resolve(params.sourceDir, rel)),
    allow: build.allow_secret_files,
  });
  if (found.length === 0) {
    return;
  }

  const ignoreFile = source ? path.basename(source) : '.dockerignore';
  throw new LifecycleUpdateError(
    [
      `Build context would send secrets to docker build (${ignoreFile} does not exclude them):`,
      ...found.map((rel) => `    ${rel}`),
      `  Add them to ${ignoreFile}, build from git with "build": { "from": "git" },`,
      `  or list intentional files in "build.allow_secret_files".`,
    ].join('\n')
  );
}

export async function runShipImage(params: {
  step: ShipImageStep;
  workspaceRoot: string;
  host: string;
  user: string;
  identity?: string | undefined;
  sshOpts: SshRemoteOptions;
  secretSources?: string[] | undefined;
}): Promise<void> {
  const { step, workspaceRoot, host, user, identity, sshOpts } = params;

  const platform = step.platform ?? (await probeRemotePlatform(host, user, sshOpts));
  console.log(
    chalk.blue(`  Target platform: ${platform}${step.platform ? '' : ' (from server)'}`)
  );

  if (step.build) {
    const source = await prepareBuildSource(step, workspaceRoot);
    try {
      await assertBuildContextClean({
        step,
        sourceDir: source.cwd,
        secretSources: params.secretSources,
      });
      const args = buildDockerBuildArgs(step, platform);
      console.log(chalk.blue(`  Building locally from ${source.description}: docker ${args.join(' ')}`));
      await localSpawn('docker', args, { cwd: source.cwd });
    } finally {
      await source.cleanup();
    }
  } else {
    const localPlatform = await inspectLocalImagePlatform(step.image);
    if (!platformsMatch(localPlatform, platform)) {
      throw new LifecycleUpdateError(
        `Local image ${step.image} is ${localPlatform} but the server needs ${platform}. Add "build" to the step or rebuild with --platform ${platform}.`
      );
    }
  }

  const method = await resolveShipMethod(step);
  if (method === 'pussh') {
    const args = buildPusshArgs({ image: step.image, host, user, identity });
    console.log(chalk.blue(`  Shipping with docker pussh → ${user}@${host}`));
    await localSpawn('docker', args, { cwd: workspaceRoot });
  } else {
    console.log(chalk.blue(`  Shipping with docker save | gzip | ssh docker load → ${user}@${host}`));
    const save = localSpawnStdout('docker', ['save', step.image], { cwd: workspaceRoot });
    const gz = save.stdout.pipe(createGzip());
    await Promise.all([
      sshSpawnWithInput(host, user, REMOTE_LOAD_COMMAND, gz, sshOpts),
      save.done,
    ]);
  }
  console.log(chalk.green(`  Shipped ${step.image} to ${host}`));
}

/**
 * Plan for --dry-run. Runs the local-only checks (git export, secrets
 * preflight, pussh detection) so a dry run fails where a real run would;
 * never touches SSH or builds.
 */
export async function describeShipImagePlan(
  step: ShipImageStep,
  workspaceRoot: string,
  secretSources?: string[] | undefined
): Promise<string[]> {
  const lines: string[] = [];
  const platform = step.platform ?? '<probed from server Docker daemon>';
  if (step.build) {
    const source = await prepareBuildSource(step, workspaceRoot);
    try {
      await assertBuildContextClean({ step, sourceDir: source.cwd, secretSources });
      lines.push(`Build context check passed (${source.description})`);
      lines.push(
        `Would build locally from ${source.description}: docker ${buildDockerBuildArgs(step, platform).join(' ')}`
      );
    } finally {
      await source.cleanup();
    }
  } else {
    lines.push(`Would ship existing local image ${step.image} (must match ${platform})`);
  }
  const method = await resolveShipMethod(step);
  lines.push(
    method === 'pussh'
      ? `Would ship with docker pussh (changed layers only)`
      : `Would ship with docker save | gzip | ssh '${REMOTE_LOAD_COMMAND}'`
  );
  return lines;
}
