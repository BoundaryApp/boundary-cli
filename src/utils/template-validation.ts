import fs from 'fs-extra';
import path from 'path';
import chalk from 'chalk';
import { getInfrastructureWorkspaceRoot } from './paths';
import { getUserDataEnvFileCandidates, resolveUserDataTemplate } from './user-data-substitution';

export interface TemplateVariable {
  name: string;
  lineNumber: number;
  context: string;
  source: 'user_data.tftpl' | 'infrastructure-config.json';
}

export interface VariableSource {
  name: string;
  value: string | undefined;
  source: 'env_file' | 'terraform_var' | 'built_in' | 'missing';
  file?: string;
}

export interface TemplateValidationResult {
  isValid: boolean;
  variables: TemplateVariable[];
  sources: VariableSource[];
  missing: string[];
  warnings: string[];
  errors: string[];
}

const SECRET_NAME_PATTERN = /(key|token|secret|password|passwd|pass|credentials?)$/i;

export function isSecretVariableName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name);
}

/**
 * Value as shown in preflight output: secrets become `(set, N chars)`, long values are truncated.
 */
export function formatVariableValueForDisplay(name: string, value: string | undefined): string {
  if (!value) {
    return '(empty)';
  }
  if (isSecretVariableName(name)) {
    return `(set, ${value.length} chars)`;
  }
  return value.length > 50 ? value.substring(0, 47) + '...' : value;
}

export class TemplateValidator {
  private projectRoot: string;

  constructor(projectRoot?: string) {
    this.projectRoot = projectRoot || getInfrastructureWorkspaceRoot();
  }

  /**
   * Main validation method for user data templates
   */
  async validateUserDataTemplate(
    project: string,
    environment: string,
    provider: string,
    userDataScript?: string
  ): Promise<TemplateValidationResult> {
    const result: TemplateValidationResult = {
      isValid: true,
      variables: [],
      sources: [],
      missing: [],
      warnings: [],
      errors: []
    };

    try {
      const scriptPath = await resolveUserDataTemplate(this.projectRoot, userDataScript);

      if (!scriptPath) {
        result.errors.push(
          `User data script not found at workspace root (tried ${userDataScript || 'user_data'}.tftpl, user_data.tftpl)`
        );
        result.isValid = false;
        return result;
      }

      // Extract variables from the template
      const scriptContent = await fs.readFile(scriptPath, 'utf-8');
      result.variables = this.extractTemplateVariables(scriptContent, 'user_data.tftpl');

      // Get available variable sources
      result.sources = await this.getAvailableVariables(project, environment, provider);

      // Validate variable availability
      const missing = this.findMissingVariables(result.variables, result.sources);
      result.missing = missing;

      if (missing.length > 0) {
        result.isValid = false;
        result.errors.push(`Missing ${missing.length} template variable(s): ${missing.join(', ')}`);
      }

      // Add warnings for potential issues
      result.warnings = this.generateWarnings(result.variables, result.sources);

    } catch (error) {
      result.isValid = false;
      result.errors.push(`Validation failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    return result;
  }

  /**
   * Collect names assigned in the script (`NAME=...` / `export NAME=...`).
   * These are runtime shell locals, not Boundary template inputs.
   */
  private collectAssignedShellNames(content: string): Set<string> {
    const assigned = new Set<string>();
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/);
      if (match?.[1]) {
        assigned.add(match[1]);
      }
    }
    return assigned;
  }

  /**
   * Extract template variables from script content
   */
  private extractTemplateVariables(content: string, source: string): TemplateVariable[] {
    const variables: TemplateVariable[] = [];
    const lines = content.split('\n');
    const assignedInScript = this.collectAssignedShellNames(content);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) continue;
      const lineNumber = i + 1;

      // Match ${variable_name} patterns
      const matches = line.match(/\$\{([^}]+)\}/g);
      if (matches) {
        for (const match of matches) {
          let varName = match.slice(2, -1); // Remove ${ and }

          // Normalize bash parameter expansion: ${var#pattern}, ${var%pattern}, etc.
          // Extract base variable name (before # or %) for validation
          const paramExpansionMatch = varName.match(/^([^#%]+)[#%]/);
          if (paramExpansionMatch?.[1]) {
            varName = paramExpansionMatch[1];
          }

          // Skip if it's a shell variable (already defined in the script)
          if (this.isShellVariable(varName, assignedInScript)) {
            continue;
          }

          variables.push({
            name: varName,
            lineNumber,
            context: line?.trim() || '',
            source: source as any
          });
        }
      }
    }

    // Remove duplicates while preserving order
    const unique = variables.filter((v, index, self) => 
      index === self.findIndex(t => t.name === v.name)
    );

    return unique;
  }

  /**
   * Check if a variable is a shell variable (defined within the script)
   */
  private isShellVariable(varName: string, assignedInScript?: Set<string>): boolean {
    if (assignedInScript?.has(varName)) {
      return true;
    }

    // Common shell variables that are defined within scripts
    const shellVars = [
      'SSH_KEYS', 'ROOT_KEYS', 'UBUNTU_KEYS', 'USER_KEYS', 'KEY_COUNT',
      'WORKING_DIR', 'DOCKER_COMPOSE_INSTALLED', 'version', 'tempDir',
      'tempFile', 'username', 'user_dir', 'user_auth_keys',
      'mounted_volumes_array', 'MOUNTED_VOLUMES_ARRAY', 'mount_point'
    ];

    return shellVars.includes(varName) || 
           varName.startsWith('_') || 
           varName.includes('_DIR') ||
           varName.includes('_FILE') ||
           varName.includes('_PATH') ||
           varName.includes('[@]') ||
           varName.includes('[*]') ||
           varName.includes('[0]') ||
           varName.startsWith('#');
  }

  /**
   * Get available variables from all sources
   */
  private async getAvailableVariables(project: string, environment: string, provider: string): Promise<VariableSource[]> {
    const sources: VariableSource[] = [];

    // 1. Built-in deployment variables
    const builtInVars = [
      'project_name', 'environment', 'cloud_provider'
    ];

    for (const varName of builtInVars) {
      sources.push({
        name: varName,
        value: this.getBuiltInValue(varName, project, environment, provider),
        source: 'built_in'
      });
    }

    // 2. Environment variables (TF_VAR_*)
    const envVars = this.getEnvironmentVariables();
    for (const [name, value] of Object.entries(envVars)) {
      sources.push({
        name,
        value,
        source: 'terraform_var',
        file: 'environment'
      });
    }

    // 3. User data environment file (flat workspace; supports prod↔production aliases)
    const userDataCandidates = getUserDataEnvFileCandidates(this.projectRoot, environment);
    for (const userDataEnvPath of userDataCandidates) {
      if (await fs.pathExists(userDataEnvPath)) {
        const userDataVars = await this.parseEnvFile(userDataEnvPath);
        for (const [name, value] of Object.entries(userDataVars)) {
          sources.push({
            name,
            value,
            source: 'env_file',
            file: path.basename(userDataEnvPath),
          });
        }
        break;
      }
    }

    // sudo_password_hash is computed from sudo_password at deploy (see addSudoPasswordHash).
    const has = (name: string) => sources.some((s) => s.name.toLowerCase() === name);
    if (has('sudo_password') && !has('sudo_password_hash')) {
      sources.push({ name: 'sudo_password_hash', value: '(computed from sudo_password)', source: 'built_in' });
    }

    // 4. Environment-specific .env.<environment>
    const envSpecificPath = path.join(this.projectRoot, `.env.${environment}`);
    if (await fs.pathExists(envSpecificPath)) {
      const envSpecificVars = await this.parseEnvFile(envSpecificPath);
      for (const [name, value] of Object.entries(envSpecificVars)) {
        if (!sources.find((s) => s.name === name)) {
          sources.push({
            name,
            value,
            source: 'env_file',
            file: `.env.${environment}`,
          });
        }
      }
    }

    // 5. Root-level .env
    const rootEnvPath = path.join(this.projectRoot, '.env');
    if (await fs.pathExists(rootEnvPath)) {
      const rootVars = await this.parseEnvFile(rootEnvPath);
      for (const [name, value] of Object.entries(rootVars)) {
        if (!sources.find((s) => s.name === name)) {
          sources.push({
            name,
            value,
            source: 'env_file',
            file: '.env',
          });
        }
      }
    }

    return sources;
  }

  /**
   * Get built-in variable values
   */
  private getBuiltInValue(varName: string, project: string, environment: string, provider: string): string {
    switch (varName) {
      case 'project_name':
        return project;
      case 'environment':
        return environment;
      case 'cloud_provider':
        return provider;
      default:
        return '';
    }
  }

  /**
   * Get environment variables
   */
  private getEnvironmentVariables(): Record<string, string> {
    const envVars: Record<string, string> = {};
    
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith('TF_VAR_')) {
        const varName = key.slice(7); // Remove TF_VAR_ prefix
        envVars[varName] = value || '';
      }
    }

    return envVars;
  }

  /**
   * Parse environment file
   */
  private async parseEnvFile(filePath: string): Promise<Record<string, string>> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const vars: Record<string, string> = {};

      for (const line of content.split('\n')) {
        const trimmedLine = line.trim();
        if (trimmedLine && !trimmedLine.startsWith('#')) {
          const equalIndex = trimmedLine.indexOf('=');
          if (equalIndex > 0) {
            const key = trimmedLine.substring(0, equalIndex).trim();
            const value = trimmedLine.substring(equalIndex + 1).trim();
            vars[key] = value;
          }
        }
      }

      return vars;
    } catch (error) {
      return {};
    }
  }

  /**
   * Find missing variables
   */
  private findMissingVariables(variables: TemplateVariable[], sources: VariableSource[]): string[] {
    // Create a map of available variables (case-insensitive)
    const availableVarsMap = new Map<string, string>();
    for (const source of sources) {
      // Store both original case and lowercase versions
      availableVarsMap.set(source.name, source.name);
      availableVarsMap.set(source.name.toLowerCase(), source.name);
    }
    
    const missing: string[] = [];

    for (const variable of variables) {
      const varNameLower = variable.name.toLowerCase();
      if (!availableVarsMap.has(variable.name) && !availableVarsMap.has(varNameLower)) {
        // The hash comes from sudo_password, which is what the user has to set.
        const name = varNameLower === 'sudo_password_hash' ? 'sudo_password' : variable.name;
        if (!missing.includes(name)) missing.push(name);
      }
    }

    return missing;
  }

  /**
   * Generate warnings for potential issues
   */
  private generateWarnings(variables: TemplateVariable[], sources: VariableSource[]): string[] {
    const warnings: string[] = [];

    // Check for variables with empty values
    for (const source of sources) {
      if (source.value === '' || source.value === undefined) {
        warnings.push(`Variable '${source.name}' is defined but has empty value (source: ${source.source}${source.file ? ` in ${source.file}` : ''})`);
      }
    }

    // Check for variables with placeholder values
    for (const source of sources) {
      if (source.value && (
        source.value.includes('your_') ||
        source.value.includes('example') ||
        source.value.includes('placeholder') ||
        source.value.includes('TODO') ||
        source.value.includes('FIXME')
      )) {
        const shown = isSecretVariableName(source.name)
          ? formatVariableValueForDisplay(source.name, source.value)
          : `"${source.value}"`;
        warnings.push(`Variable '${source.name}' may contain placeholder value: ${shown}`);
      }
    }

    return warnings;
  }

  /**
   * Print validation results in a user-friendly format
   */
  printValidationResults(result: TemplateValidationResult, project: string, environment: string): void {
    console.log(chalk.magenta.bold(`\n🔍 Template Variable Validation for ${project}/${environment}`));

    if (result.isValid) {
      console.log(chalk.green('✅ All template variables are available'));
    } else {
      console.log(chalk.red('❌ Template validation failed'));
    }

    // Show variables found
    if (result.variables.length > 0) {
      console.log(chalk.blue(`\n📋 Template Variables Found (${result.variables.length}):`));
      for (const variable of result.variables) {
        const isAvailable = result.sources.some(s => 
          s.name === variable.name || s.name.toLowerCase() === variable.name.toLowerCase()
        );
        const status = isAvailable ? chalk.green('✓') : chalk.red('✗');
        console.log(`  ${status} ${variable.name} (line ${variable.lineNumber})`);
      }
    }

    // Show missing variables
    if (result.missing.length > 0) {
      console.log(chalk.red(`\n❌ Missing Variables (${result.missing.length}):`));
      for (const missing of result.missing) {
        console.log(`  - ${missing}`);
      }
    }

    // Show variable sources
    if (result.sources.length > 0) {
      console.log(chalk.blue(`\n📁 Available Variables (${result.sources.length}):`));
      const grouped = this.groupVariablesBySource(result.sources);
      
      for (const [source, vars] of Object.entries(grouped)) {
        console.log(chalk.cyan(`  ${source}:`));
        for (const variable of vars) {
          console.log(`    ${variable.name} = ${formatVariableValueForDisplay(variable.name, variable.value)}`);
        }
      }
    }

    // Show warnings
    if (result.warnings.length > 0) {
      console.log(chalk.yellow(`\n⚠️  Warnings (${result.warnings.length}):`));
      for (const warning of result.warnings) {
        console.log(`  - ${warning}`);
      }
    }

    // Show errors
    if (result.errors.length > 0) {
      console.log(chalk.red(`\n❌ Errors (${result.errors.length}):`));
      for (const error of result.errors) {
        console.log(`  - ${error}`);
      }
    }

    console.log(''); // Empty line for spacing
  }

  /**
   * Group variables by their source for display
   */
  private groupVariablesBySource(sources: VariableSource[]): Record<string, VariableSource[]> {
    const grouped: Record<string, VariableSource[]> = {};

    for (const source of sources) {
      const key = `${source.source}${source.file ? ` (${source.file})` : ''}`;
      if (!grouped[key]) {
        grouped[key] = [];
      }
      grouped[key].push(source);
    }

    return grouped;
  }
}
