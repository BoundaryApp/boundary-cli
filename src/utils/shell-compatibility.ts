import { execSync } from 'child_process';
import chalk from 'chalk';

export interface ShellInfo {
  name: string;
  isFish: boolean;
  isBash: boolean;
  isZsh: boolean;
  version?: string;
}

export class ShellCompatibility {
  /**
   * Detect the current shell
   */
  static detectShell(): ShellInfo {
    const shell = process.env['SHELL'] || '';
    const shellName = shell.split('/').pop() || 'unknown';
    const version = this.getShellVersion(shellName);
    
    return {
      name: shellName,
      isFish: shellName === 'fish',
      isBash: shellName === 'bash',
      isZsh: shellName === 'zsh',
      ...(version !== undefined ? { version } : {}),
    };
  }

  /**
   * Get shell version
   */
  private static getShellVersion(shellName: string): string | undefined {
    try {
      switch (shellName) {
        case 'fish':
          const fishVersion = execSync('fish --version', { encoding: 'utf8' }).trim();
          return fishVersion;
        case 'bash':
          const bashVersion = execSync('bash --version', { encoding: 'utf8' }).split('\n')[0];
          return bashVersion;
        case 'zsh':
          const zshVersion = execSync('zsh --version', { encoding: 'utf8' }).trim();
          return zshVersion;
        default:
          return undefined;
      }
    } catch {
      return undefined;
    }
  }

  /**
   * Check if we're running in an interactive shell
   */
  static isInteractive(): boolean {
    return process.stdin.isTTY && process.stdout.isTTY;
  }

  /**
   * Source environment variables in a shell-compatible way
   */
  static async sourceEnvironmentFile(filePath: string, shellInfo: ShellInfo): Promise<Record<string, string>> {
    try {
      const fs = await import('fs-extra');
      const content = await fs.readFile(filePath, 'utf8');
      
      const envVars: Record<string, string> = {};
      
      for (const line of content.split('\n')) {
        const trimmedLine = line.trim();
        
        // Skip comments and empty lines
        if (!trimmedLine || trimmedLine.startsWith('#')) {
          continue;
        }

        // Handle different shell formats
        if (shellInfo.isFish) {
          // Fish shell: convert VAR=val to set -x VAR val
          const fishMatch = trimmedLine.match(/^([A-Za-z0-9_]+)="?(.*)"?$/);
          if (fishMatch) {
            const varName = fishMatch[1];
            const varValue = fishMatch[2];
            if (varName !== undefined && varValue !== undefined) {
              envVars[varName] = varValue;
            }
          }
        } else {
          // Bash/Zsh: handle export VAR=val or VAR=val
          const bashMatch = trimmedLine.match(/^(?:export\s+)?([A-Za-z0-9_]+)="?(.*)"?$/);
          if (bashMatch) {
            const varName = bashMatch[1];
            const varValue = bashMatch[2];
            if (varName !== undefined && varValue !== undefined) {
              envVars[varName] = varValue;
            }
          }
        }
      }
      
      return envVars;
    } catch (error) {
      console.log(chalk.yellow(`⚠️  Failed to source environment file: ${filePath}`));
      return {};
    }
  }

  /**
   * Export environment variables in a shell-compatible way
   */
  static exportEnvironmentVariables(envVars: Record<string, string>, shellInfo: ShellInfo): void {
    for (const [key, value] of Object.entries(envVars)) {
      process.env[key] = value;
      
      if (shellInfo.isFish) {
        // For fish shell, we can't directly set environment variables in the parent process
        // But we can log the command that would be used
        console.log(chalk.blue(`  set -x ${key} "${value}"`));
      } else {
        // For bash/zsh, we can set them in the current process
        process.env[key] = value;
      }
    }
  }

  /**
   * Generate shell-specific commands for setting environment variables
   */
  static generateShellCommands(envVars: Record<string, string>, shellInfo: ShellInfo): string[] {
    const commands: string[] = [];
    
    for (const [key, value] of Object.entries(envVars)) {
      if (shellInfo.isFish) {
        commands.push(`set -x ${key} "${value}"`);
      } else {
        commands.push(`export ${key}="${value}"`);
      }
    }
    
    return commands;
  }

  /**
   * Print shell compatibility information
   */
  static printShellInfo(): void {
    const shellInfo = this.detectShell();
    
    console.log(chalk.blue(`\n🐚 Shell Information:`));
    console.log(chalk.blue(`  Shell: ${shellInfo.name}`));
    if (shellInfo.version) {
      console.log(chalk.blue(`  Version: ${shellInfo.version}`));
    }
    console.log(chalk.blue(`  Interactive: ${this.isInteractive() ? 'Yes' : 'No'}`));
    
    if (shellInfo.isFish) {
      console.log(chalk.yellow(`  ⚠️  Fish shell detected - some features may require manual environment variable setup`));
    }
  }

  /**
   * Check if the shell supports all required features
   */
  static checkShellCompatibility(): { compatible: boolean; issues: string[] } {
    const shellInfo = this.detectShell();
    const issues: string[] = [];
    
    if (!this.isInteractive()) {
      issues.push('Non-interactive shell detected - some features may not work properly');
    }
    
    if (shellInfo.isFish) {
      issues.push('Fish shell detected - environment variable export may require manual setup');
    }
    
    return {
      compatible: issues.length === 0,
      issues
    };
  }

  /**
   * Get shell-specific export commands for manual execution
   */
  static getManualExportCommands(envVars: Record<string, string>): string {
    const shellInfo = this.detectShell();
    const commands = this.generateShellCommands(envVars, shellInfo);
    
    if (shellInfo.isFish) {
      return `# Fish shell commands:\n${commands.join('\n')}`;
    } else {
      return `# Bash/Zsh commands:\n${commands.join('\n')}`;
    }
  }
} 