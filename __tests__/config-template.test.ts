import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import {
  applyConfigTemplates,
  applyScriptTemplates,
  ConfigTemplateError,
  parseVarArgs,
} from '../src/utils/config-template';
import { findInfrastructureConfig, listEnvironmentOverrides } from '../src/utils/config-loader';

describe('applyConfigTemplates', () => {
  const ctx = { project: 'storefront', environment: 'staging' };

  it('resolves environment, project, and vars in nested strings and arrays', () => {
    const config = {
      vars: { domain: 'staging.storefront.example', branch: '{{environment}}' },
      infrastructure: {
        networking: { domains: ['api.{{vars.domain}}', '{{ vars.domain }}'] },
        lifecycle: {
          update: {
            workdir: 'apps/{{project}}',
            steps: [{ run: 'git checkout {{vars.branch}}' }],
          },
        },
        compute: { vcpus: 2, preserve_instance: true },
      },
    };

    const out = applyConfigTemplates(config, ctx);

    expect(out.vars).toEqual({ domain: 'staging.storefront.example', branch: 'staging' });
    expect(out.infrastructure.networking.domains).toEqual([
      'api.staging.storefront.example',
      'staging.storefront.example',
    ]);
    expect(out.infrastructure.lifecycle.update.workdir).toBe('apps/storefront');
    expect(out.infrastructure.lifecycle.update.steps[0]).toEqual({ run: 'git checkout staging' });
    expect(out.infrastructure.compute).toEqual({ vcpus: 2, preserve_instance: true });
  });

  it('stringifies number and boolean vars', () => {
    const out = applyConfigTemplates({ vars: { port: 8080, debug: false }, a: '{{vars.port}}:{{vars.debug}}' }, ctx);
    expect(out.a).toBe('8080:false');
  });

  it('leaves {{environment}} in place when no environment is given', () => {
    const out = applyConfigTemplates({ d: 'boundary:{{project}}:{{environment}}' }, { project: 'p' });
    expect(out.d).toBe('boundary:p:{{environment}}');
  });

  it('passes Go-template forms through untouched', () => {
    const run = "docker inspect --format '{{.State.Running}}' app && docker ps --format '{{json .}}'";
    expect(applyConfigTemplates({ run }, ctx).run).toBe(run);
  });

  it('rejects undefined vars and lists the defined ones', () => {
    expect(() => applyConfigTemplates({ vars: { domain: 'x' }, a: '{{vars.branch}}' }, ctx)).toThrow(
      /a: \{\{vars\.branch\}\} is not defined in "vars" \(defined: domain\)/
    );
  });

  it('rejects unknown placeholders such as typos', () => {
    expect(() => applyConfigTemplates({ list: ['{{env}}'] }, ctx)).toThrow(ConfigTemplateError);
    expect(() => applyConfigTemplates({ list: ['{{env}}'] }, ctx)).toThrow(/list\[0\]: unknown placeholder \{\{env\}\}/);
  });

  it('rejects vars that reference other vars or are not scalars', () => {
    expect(() => applyConfigTemplates({ vars: { a: 'x', b: '{{vars.a}}' } }, ctx)).toThrow(
      /cannot reference other vars/
    );
    expect(() => applyConfigTemplates({ vars: { a: ['x'] } }, ctx)).toThrow(/must be a string/);
    expect(() => applyConfigTemplates({ vars: ['x'] }, ctx)).toThrow(/must be an object/);
  });

  it('does not add a vars key when the config has none', () => {
    expect(applyConfigTemplates({ a: 'x' }, ctx)).toEqual({ a: 'x' });
  });
});

describe('applyScriptTemplates', () => {
  const ctx = {
    project: 'storefront',
    environment: 'staging',
    vars: { domain: 'staging.storefront.example', branch: 'staging' },
  };

  it('resolves vars, environment and project in a startup script', () => {
    const script = [
      'REPO_BRANCH="{{vars.branch}}"',
      'echo "STOREFRONT_DOMAIN={{ vars.domain }}" > .env',
      'echo "{{project}} ({{environment}})"',
    ].join('\n');
    expect(applyScriptTemplates(script, ctx)).toBe(
      [
        'REPO_BRANCH="staging"',
        'echo "STOREFRONT_DOMAIN=staging.storefront.example" > .env',
        'echo "storefront (staging)"',
      ].join('\n')
    );
  });

  it('leaves ${...}, Go templates and unknown names for the shell', () => {
    const script = [
      'sudo adduser ${sudo_username}',
      "docker inspect -f '{{.State.Running}}' web",
      'cat > tpl <<EOF\n{{name}} {{ json . }}\nEOF',
    ].join('\n');
    expect(applyScriptTemplates(script, ctx)).toBe(script);
  });

  it('names the line of an undefined var', () => {
    expect(() => applyScriptTemplates('#!/bin/bash\necho {{vars.nope}}', ctx)).toThrow(ConfigTemplateError);
    expect(() => applyScriptTemplates('#!/bin/bash\necho {{vars.nope}}', ctx)).toThrow(
      /user_data\.tftpl:2: \{\{vars\.nope\}\} is not defined in "vars" \(defined: domain, branch\)/
    );
  });

  it('errors on vars when the config defines none', () => {
    expect(() => applyScriptTemplates('{{vars.domain}}', { project: 'p', environment: 'prod' })).toThrow(
      /is not defined in "vars"$/
    );
  });
});

describe('findInfrastructureConfig templating', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `boundary-tpl-${Date.now()}-${Math.random().toString(16).slice(2)}`, 'storefront');
    await fs.ensureDir(root);
    await fs.writeJson(join(root, 'infra.json'), {
      vars: { domain: 'storefront.example', branch: 'main' },
      infrastructure: {
        networking: { domains: ['api.{{vars.domain}}'] },
        lifecycle: { update: { workdir: 'app', steps: [{ run: 'git checkout {{vars.branch}}' }] } },
      },
    });
  });

  afterEach(async () => {
    await fs.remove(join(root, '..'));
  });

  it('applies per-environment vars on top of base vars', async () => {
    await fs.writeJson(join(root, 'infra.staging.json'), {
      vars: { domain: 'staging.storefront.example', branch: 'staging' },
    });

    const staging = await findInfrastructureConfig({ projectRoot: root, environment: 'staging' });
    expect(staging.config.infrastructure.networking.domains).toEqual(['api.staging.storefront.example']);
    expect(staging.config.infrastructure.lifecycle.update.steps).toEqual([{ run: 'git checkout staging' }]);

    const production = await findInfrastructureConfig({ projectRoot: root, environment: 'production' });
    expect(production.config.infrastructure.networking.domains).toEqual(['api.storefront.example']);
  });

  it('uses the workspace directory name for {{project}}', async () => {
    await fs.writeJson(join(root, 'infra.dev.json'), { vars: { domain: '{{project}}.test' } });
    const { config } = await findInfrastructureConfig({ projectRoot: root, environment: 'dev' });
    expect(config.infrastructure.networking.domains).toEqual(['api.storefront.test']);
  });

  it('validates but keeps placeholders with keepPlaceholders', async () => {
    const { config } = await findInfrastructureConfig({ projectRoot: root, keepPlaceholders: true });
    expect(config.infrastructure.networking.domains).toEqual(['api.{{vars.domain}}']);
    expect(config.vars).toEqual({ domain: 'storefront.example', branch: 'main' });

    await fs.writeJson(join(root, 'infra.staging.json'), { extra: '{{vars.nope}}' });
    await expect(
      findInfrastructureConfig({ projectRoot: root, environment: 'staging', keepPlaceholders: true })
    ).rejects.toThrow(/\{\{vars\.nope\}\}/);
  });

  it('names both files when a placeholder is invalid', async () => {
    await fs.writeJson(join(root, 'infra.staging.json'), { vars: { domian: 'typo' }, extra: '{{vars.nope}}' });
    await expect(findInfrastructureConfig({ projectRoot: root, environment: 'staging' })).rejects.toThrow(
      /Invalid placeholder in .*infra\.json \+ .*infra\.staging\.json: extra: \{\{vars\.nope\}\}/
    );
  });

  it('lists environments that have override files', async () => {
    await fs.writeJson(join(root, 'infra.staging.json'), {});
    await fs.writeJson(join(root, 'infrastructure-config.production.json'), {});
    await fs.writeJson(join(root, 'infra.production.json'), {});
    expect(await listEnvironmentOverrides(root)).toEqual(['production', 'staging']);
  });
});

describe('parseVarArgs', () => {
  it('parses repeated name=value pairs, keeping = in values', () => {
    expect(parseVarArgs(['ref=abc123', 'q=a=b', 'empty='])).toEqual({
      ref: 'abc123',
      q: 'a=b',
      empty: '',
    });
    expect(parseVarArgs(undefined)).toEqual({});
  });

  it('rejects malformed, invalid, duplicate and control-character input', () => {
    expect(() => parseVarArgs(['ref'])).toThrow(/expected name=value/);
    expect(() => parseVarArgs(['=x'])).toThrow(/expected name=value/);
    expect(() => parseVarArgs(['bad.name=x'])).toThrow(/invalid name/);
    expect(() => parseVarArgs(['ref=a', 'ref=b'])).toThrow(/more than once/);
    expect(() => parseVarArgs(['ref=a\nrm -rf /'])).toThrow(/control characters/);
  });
});

describe('findInfrastructureConfig varOverrides', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `boundary-varov-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await fs.ensureDir(root);
    await fs.writeJson(join(root, 'infra.json'), {
      vars: { ref: 'origin/main', domain: 'example.com' },
      infrastructure: { lifecycle: { update: { ref: '{{vars.ref}}', url: 'https://{{vars.domain}}' } } },
    });
    await fs.writeJson(join(root, 'infra.staging.json'), { vars: { ref: 'origin/staging' } });
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  it('wins over infra.json and infra.<env>.json', async () => {
    const { config } = await findInfrastructureConfig({
      projectRoot: root,
      environment: 'staging',
      varOverrides: { ref: 'deadbeef' },
    });
    expect(config.infrastructure.lifecycle.update.ref).toBe('deadbeef');
    expect(config.infrastructure.lifecycle.update.url).toBe('https://example.com');
    expect(config.vars.ref).toBe('deadbeef');
  });

  it('resolves {{environment}} inside an override value', async () => {
    const { config } = await findInfrastructureConfig({
      projectRoot: root,
      environment: 'staging',
      varOverrides: { ref: 'origin/{{environment}}' },
    });
    expect(config.infrastructure.lifecycle.update.ref).toBe('origin/staging');
  });

  it('errors on a name that is not defined in vars', async () => {
    await expect(
      findInfrastructureConfig({ projectRoot: root, environment: 'staging', varOverrides: { rev: 'x' } })
    ).rejects.toThrow(/--var rev: "rev" is not defined in "vars" \(defined: ref, domain\)/);
  });
});
