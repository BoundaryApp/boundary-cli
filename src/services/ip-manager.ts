import { db } from '../db/connection';
import { reservedIPs } from '../db/schema';
import type { ReservedIP } from '../types/index';
import chalk from 'chalk';
import { eq, and, sql } from 'drizzle-orm';
import { recordReservedIp } from '../cost/ledger-hooks';

export class IPManager {
  // List all reserved IPs for a provider/region
  async list(provider: string, region?: string): Promise<ReservedIP[]> {
    const where = region ? and(eq(reservedIPs.provider, provider), eq(reservedIPs.region, region)) : eq(reservedIPs.provider, provider);
    const rows = await db.select().from(reservedIPs).where(where);
    return rows.map(this.rowToReservedIP);
  }

  // Allocate a new reserved IP or reuse an available one
  async allocate(options: {
    provider: string;
    region: string;
    project?: string;
    environment?: string;
    label?: string;
  }): Promise<ReservedIP> {
    // Provider-specific logic should go here (stub for now)
    // 1. Try to find available IP in DB
    const available = await db.select().from(reservedIPs).where(
      and(
        eq(reservedIPs.provider, options.provider),
        eq(reservedIPs.region, options.region),
        eq(reservedIPs.status, 'available')
      )
    );
    if (available.length > 0) {
      const ip = available[0];
      if (!ip) {
        throw new Error('Available IP row unexpectedly missing');
      }
      // Mark as in_use
      await db.update(reservedIPs)
        .set({ status: 'in_use', project: options.project, environment: options.environment, allocatedAt: new Date() })
        .where(eq(reservedIPs.id, ip.id));
      if (options.project && options.environment) {
        await recordReservedIp(
          { project: options.project, environment: options.environment, provider: options.provider },
          { remoteId: ip.ip, region: options.region },
          'allocated'
        );
      }
      return this.rowToReservedIP({ ...ip, status: 'in_use', project: options.project, environment: options.environment, allocatedAt: new Date() });
    }
    // 2. Otherwise, call provider API to allocate (stub)
    // TODO: Implement provider-specific allocation
    throw new Error('Provider-specific IP allocation not implemented yet');
  }

  // Release a reserved IP (mark as available)
  async release(ipId: string): Promise<void> {
    // Looked up for the cost ledger only; a failure here must not stop the release.
    let row: Awaited<ReturnType<IPManager['lookupRow']>>;
    try {
      row = await this.lookupRow(ipId);
    } catch (err) {
      console.log(chalk.yellow(`⚠️  Could not update the cost ledger: ${err instanceof Error ? err.message : String(err)}`));
    }
    await db.update(reservedIPs)
      .set({ status: 'available', releasedAt: new Date() })
      .where(eq(reservedIPs.id, ipId));
    if (row?.project && row.environment) {
      await recordReservedIp(
        { project: row.project, environment: row.environment, provider: row.provider },
        { remoteId: row.ip, region: row.region },
        'released'
      );
    }
  }

  private async lookupRow(ipId: string) {
    const [row] = await db.select().from(reservedIPs).where(eq(reservedIPs.id, ipId));
    return row;
  }

  // Register an existing IP (manual registration)
  async register(ip: Omit<ReservedIP, 'createdAt'>): Promise<ReservedIP> {
    const now = new Date();
    await db.insert(reservedIPs).values({ ...ip, createdAt: now, manualRegistration: true });
    return { ...ip, createdAt: now, manualRegistration: true };
  }

  // Cleanup unused IPs (e.g., available for > N days)
  async cleanup(provider: string, region: string, maxAgeDays: number = 7): Promise<ReservedIP[]> {
    const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000);
    const unused = await db.select().from(reservedIPs).where(
      and(
        eq(reservedIPs.provider, provider),
        eq(reservedIPs.region, region),
        eq(reservedIPs.status, 'available'),
        sql`released_at < ${cutoff.getTime() / 1000}`
      )
    );
    return unused.map(this.rowToReservedIP);
  }

  private rowToReservedIP(row: any): ReservedIP {
    const allocatedAt = row.allocatedAt
      ? new Date(row.allocatedAt)
      : (row.allocated_at ? new Date(row.allocated_at) : undefined);
    const releasedAt = row.releasedAt
      ? new Date(row.releasedAt)
      : (row.released_at ? new Date(row.released_at) : undefined);
    const label = row.label ?? undefined;
    const attachedTo = row.attachedTo ?? row.attached_to ?? undefined;
    const project = row.project ?? undefined;
    const environment = row.environment ?? undefined;
    const metadata = row.metadata
      ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata)
      : undefined;

    return {
      id: row.id,
      provider: row.provider,
      region: row.region,
      ip: row.ip,
      status: row.status,
      createdAt: new Date(row.createdAt ?? row.created_at),
      manualRegistration: row.manualRegistration ?? row.manual_registration ?? false,
      ...(label !== undefined ? { label } : {}),
      ...(attachedTo !== undefined ? { attachedTo } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(environment !== undefined ? { environment } : {}),
      ...(allocatedAt !== undefined ? { allocatedAt } : {}),
      ...(releasedAt !== undefined ? { releasedAt } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
  }
} 