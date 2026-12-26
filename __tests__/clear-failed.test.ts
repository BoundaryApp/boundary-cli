import { describe, it, expect, vi } from 'vitest';
import { clearFailedCommand } from '../src/commands/clear-failed';

describe('clear-failed command', () => {
  it('should have proper command structure', () => {
    // Mock Commander
    const mockProgram = {
      command: vi.fn().mockReturnThis(),
      description: vi.fn().mockReturnThis(),
      option: vi.fn().mockReturnThis(),
      action: vi.fn().mockReturnThis(),
    };
    
    // Call the command function
    clearFailedCommand(mockProgram);
    
    // Verify the command was set up correctly
    expect(mockProgram.command).toHaveBeenCalledWith('clear-failed');
    expect(mockProgram.description).toHaveBeenCalledWith('Clear all failed deployments from the database');
    
    // Verify options were added
    expect(mockProgram.option).toHaveBeenCalledWith('-f, --force', 'Skip confirmation prompt');
    expect(mockProgram.option).toHaveBeenCalledWith('--dry-run', 'Show what would be cleared without actually clearing');
    expect(mockProgram.option).toHaveBeenCalledWith('--project <project>', 'Clear failed deployments for specific project only');
    expect(mockProgram.option).toHaveBeenCalledWith('--provider <provider>', 'Clear failed deployments for specific provider only');
    expect(mockProgram.option).toHaveBeenCalledWith('--older-than <days>', 'Clear failed deployments older than specified days', expect.any(Function));
    
    // Verify action was set
    expect(mockProgram.action).toHaveBeenCalledWith(expect.any(Function));
  });
}); 