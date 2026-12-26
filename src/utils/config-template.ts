/**
 * `{{ }}` placeholders in infra.json string values.
 *
 * Supported:
 *   {{environment}}  — the environment being loaded (left as-is when none is given)
 *   {{project}}      — the project name (workspace directory name)
 *   {{vars.<name>}}  — a value from the top-level `vars` object (deep-merged per environment)
 *
 * Any other `{{identifier}}` is an error, so typos fail loudly. Forms that are not a bare
 * identifier — Go templates such as `{{.State.Running}}` or `{{json .}}` — pass through untouched.
 *
 * The same placeholders work in the startup script (user_data.tftpl) at deploy; see
 * applyScriptTemplates.
 */

export interface ConfigTemplateContext {
  project: string;
  environment?: string | undefined;
}

export class ConfigTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigTemplateError';
  }
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)\s*\}\}/g;

type Resolver = (name: string, location: string) => string | undefined;

function substitute(value: string, resolve: Resolver, location: string): string {
  return value.replace(PLACEHOLDER, (match, name: string) => {
    const resolved = resolve(name, location);
    return resolved === undefined ? match : resolved;
  });
}

function builtinResolver(ctx: ConfigTemplateContext): Resolver {
  return (name, location) => {
    if (name === 'project') {
      return ctx.project;
    }
    if (name === 'environment') {
      // Without an environment, keep the placeholder for later (e.g. Mailgun description).
      return ctx.environment;
    }
    if (name.startsWith('vars.')) {
      throw new ConfigTemplateError(
        `${location}: "vars" values cannot reference other vars ({{${name}}})`
      );
    }
    throw new ConfigTemplateError(
      `${location}: unknown placeholder {{${name}}}. Use {{environment}}, {{project}}, or {{vars.<name>}}`
    );
  };
}

/** Validate the `vars` block and resolve {{environment}} / {{project}} inside its values. */
export function resolveConfigVars(
  rawVars: unknown,
  ctx: ConfigTemplateContext
): Record<string, string> {
  if (rawVars === undefined || rawVars === null) {
    return {};
  }
  if (typeof rawVars !== 'object' || Array.isArray(rawVars)) {
    throw new ConfigTemplateError('"vars" must be an object of name → string');
  }

  const resolve = builtinResolver(ctx);
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawVars as Record<string, unknown>)) {
    if (!/^[A-Za-z_][\w-]*$/.test(name)) {
      throw new ConfigTemplateError(`vars.${name}: invalid name (letters, digits, _ and - only)`);
    }
    if (typeof value === 'string') {
      vars[name] = substitute(value, resolve, `vars.${name}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      vars[name] = String(value);
    } else {
      throw new ConfigTemplateError(`vars.${name}: must be a string, number, or boolean`);
    }
  }
  return vars;
}

/**
 * Parse repeated `--var name=value` CLI arguments. Names follow the `vars` rules; values may be
 * empty but may not contain control characters, since vars are pasted into step commands.
 */
export function parseVarArgs(args: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of args ?? []) {
    const eq = arg.indexOf('=');
    if (eq <= 0) {
      throw new ConfigTemplateError(`--var ${arg}: expected name=value`);
    }
    const name = arg.slice(0, eq);
    const value = arg.slice(eq + 1);
    if (!/^[A-Za-z_][\w-]*$/.test(name)) {
      throw new ConfigTemplateError(`--var ${name}: invalid name (letters, digits, _ and - only)`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(value)) {
      throw new ConfigTemplateError(`--var ${name}: value contains control characters`);
    }
    if (Object.prototype.hasOwnProperty.call(out, name)) {
      throw new ConfigTemplateError(`--var ${name}: given more than once`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * Replace `vars` values in a merged (unresolved) config with per-run overrides. A name that is
 * not already defined in `vars` is an error, so a typo can't silently do nothing.
 */
export function applyVarOverrides<T>(config: T, overrides: Record<string, string>): T {
  const root = (config ?? {}) as Record<string, unknown>;
  const rawVars = root['vars'];
  const defined =
    rawVars && typeof rawVars === 'object' && !Array.isArray(rawVars)
      ? (rawVars as Record<string, unknown>)
      : {};
  for (const name of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(defined, name)) {
      const known = Object.keys(defined);
      throw new ConfigTemplateError(
        `--var ${name}: "${name}" is not defined in "vars"` +
          (known.length > 0 ? ` (defined: ${known.join(', ')})` : '; add a default to infra.json first')
      );
    }
  }
  return { ...root, vars: { ...defined, ...overrides } } as T;
}

function walk(node: unknown, resolve: Resolver, location: string): unknown {
  if (typeof node === 'string') {
    return substitute(node, resolve, location);
  }
  if (Array.isArray(node)) {
    return node.map((item, i) => walk(item, resolve, `${location}[${i}]`));
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = walk(value, resolve, location ? `${location}.${key}` : key);
    }
    return out;
  }
  return node;
}

/**
 * Resolve placeholders in every string value of a (merged) infra config.
 * Returns a new object; `vars` in the result holds the resolved values.
 */
export function applyConfigTemplates<T>(config: T, ctx: ConfigTemplateContext): T {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return config;
  }

  const root = config as Record<string, unknown>;
  const vars = resolveConfigVars(root['vars'], ctx);
  const builtin = builtinResolver(ctx);

  const resolve: Resolver = (name, location) => {
    if (name.startsWith('vars.')) {
      const key = name.slice('vars.'.length);
      if (!Object.prototype.hasOwnProperty.call(vars, key)) {
        const known = Object.keys(vars);
        throw new ConfigTemplateError(
          `${location}: {{${name}}} is not defined in "vars"` +
            (known.length > 0 ? ` (defined: ${known.join(', ')})` : '')
        );
      }
      return vars[key];
    }
    return builtin(name, location);
  };

  const { vars: _rawVars, ...rest } = root;
  const templated = walk(rest, resolve, '') as Record<string, unknown>;
  return (root['vars'] === undefined ? templated : { vars, ...templated }) as T;
}

export interface ScriptTemplateContext extends ConfigTemplateContext {
  /** Resolved `vars` from the merged infra config. */
  vars?: Record<string, string> | undefined;
}

/**
 * Resolve {{environment}}, {{project}} and {{vars.<name>}} in a startup script (user_data.tftpl)
 * for the environment being deployed. An undefined {{vars.<name>}} is an error. Any other
 * `{{...}}` is left alone, since shell scripts can legitimately contain mustache or Go templates.
 */
export function applyScriptTemplates(
  script: string,
  ctx: ScriptTemplateContext,
  source = 'user_data.tftpl'
): string {
  const vars = ctx.vars ?? {};
  return script
    .split('\n')
    .map((line, i) =>
      substitute(
        line,
        (name, location) => {
          if (name === 'project') {
            return ctx.project;
          }
          if (name === 'environment') {
            return ctx.environment;
          }
          if (name.startsWith('vars.')) {
            const key = name.slice('vars.'.length);
            if (!Object.prototype.hasOwnProperty.call(vars, key)) {
              const known = Object.keys(vars);
              throw new ConfigTemplateError(
                `${location}: {{${name}}} is not defined in "vars"` +
                  (known.length > 0 ? ` (defined: ${known.join(', ')})` : '')
              );
            }
            return vars[key];
          }
          return undefined;
        },
        `${source}:${i + 1}`
      )
    )
    .join('\n');
}
