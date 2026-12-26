import { randomUUID } from 'crypto';
import type { } from '../types/index';

/**
 * Generate a unique ID
 * @returns A unique identifier string
 */
export function generateId(): string {
  return randomUUID();
}

/**
 * Generate a short unique ID (8 characters)
 * @returns A short unique identifier string
 */
export function generateShortId(): string {
  return randomUUID().replace(/-/g, '').substring(0, 8);
}

/**
 * Generate a deployment ID with prefix
 * @param project Project name
 * @param environment Environment name
 * @returns A deployment identifier string
 */
export function generateDeploymentId(project: string, environment: string): string {
  const timestamp = Date.now().toString(36);
  const shortId = generateShortId();
  return `${project}-${environment}-${timestamp}-${shortId}`;
} 