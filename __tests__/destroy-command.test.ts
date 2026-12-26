// destroy.ts is imported before archive.ts on purpose: it checks the import cycle through
// destroy-pick, archive-pick and archive-host has no load-time use.
import { destroyCommand, destroyDispatch } from '../src/commands/destroy';
import { archiveCommand } from '../src/commands/archive';
import { describe, it, expect } from 'vitest';
import { Command } from 'commander';

const dispatch = (environment: string, provider: string | undefined, opts: Record<string, unknown> = {}, exists = false) =>
  destroyDispatch({ environment, provider, opts, environmentExists: () => exists });

describe('destroyDispatch', () => {
  it('reads destroy vultr as picking', () => {
    expect(dispatch('vultr', undefined)).toEqual({ kind: 'pick', provider: 'vultr' });
  });
  it('reads destroy production vultr as the Terraform form', () => {
    expect(dispatch('production', 'vultr')).toEqual({ kind: 'environment' });
    expect(dispatch('vultr', 'production')).toEqual({ kind: 'environment' });
    expect(dispatch('production', undefined)).toEqual({ kind: 'environment' });
  });
  it('refuses destroy vultr when an environment is named vultr, naming both forms', () => {
    const m = dispatch('vultr', undefined, {}, true);
    expect(m.kind).toBe('refuse');
    expect((m as { message: string }).message).toContain('boundary-cli destroy vultr --pick');
  });
  it('picks with --pick even when an environment has the name', () => {
    expect(dispatch('vultr', undefined, { pick: true }, true)).toEqual({ kind: 'pick', provider: 'vultr' });
  });
  it('refuses --force when picking', () => {
    const m = dispatch('vultr', undefined, { force: true });
    expect(m).toEqual({ kind: 'refuse', message: "--force doesn't apply when picking an instance; type the label or pass --confirm <label>." });
  });
  it('refuses pick-only options with an environment', () => {
    expect(dispatch('production', 'vultr', { skipSnapshot: true })).toEqual({
      kind: 'refuse',
      message: '--skip-snapshot only applies when picking an instance (boundary-cli destroy <provider>).',
    });
    expect(dispatch('production', 'vultr', { instance: 'x' })).toMatchObject({ kind: 'refuse' });
    expect(dispatch('production', 'vultr', { snapshotTimeout: '90' })).toEqual({
      kind: 'refuse',
      message: '--snapshot-timeout only applies when picking an instance (boundary-cli destroy <provider>).',
    });
  });
  it('lets --dry-run through in both forms', () => {
    expect(dispatch('production', 'vultr', { dryRun: true })).toEqual({ kind: 'environment' });
    expect(dispatch('vultr', undefined, { dryRun: true })).toMatchObject({ kind: 'pick' });
  });
});

describe('the destroy command', () => {
  it('loads destroy.ts before archive.ts without a load-time error', () => {
    const program = new Command();
    destroyCommand(program);
    archiveCommand(program);
    expect(program.commands.map((c) => c.name())).toEqual(['destroy', 'archive']);
  });
  it("keeps the Terraform form's options and arguments", () => {
    const program = new Command();
    destroyCommand(program);
    const cmd = program.commands[0]!;
    const flags = cmd.options.map((o) => o.flags);
    expect(flags).toContain('-f, --force');
    expect(flags).toContain('--dry-run');
    expect(cmd.registeredArguments.map((a) => `${a.required ? '<' : '['}${a.name()}${a.required ? '>' : ']'}`)).toEqual(['<environment>', '[provider]']);
  });
});
