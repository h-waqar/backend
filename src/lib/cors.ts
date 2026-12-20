import { ne } from 'drizzle-orm';
import type { AppDatabase } from '../db/client.js';
import { tenants } from '../db/schema.js';
import { normalizeOrigin } from './env.js';

export class OriginAllowlistCache {
  private cachedOrigins: Set<string> | null = null;
  private expiresAt = 0;
  private inflightRefresh: Promise<Set<string>> | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly extraOrigins: readonly string[],
    private readonly ttlMs = 30_000,
  ) {}

  invalidate(): void {
    this.cachedOrigins = null;
    this.expiresAt = 0;
  }

  async isOriginAllowed(origin: string | undefined): Promise<boolean> {
    // Allow requests with no Origin header (curl, server-to-server, healthchecks, Admin API)
    if (!origin) return true;

    const normalized = normalizeOrigin(origin);
    if (!normalized) return false;

    const allowlist = await this.getAllowlist();
    return allowlist.has(normalized);
  }

  private async getAllowlist(): Promise<Set<string>> {
    const now = Date.now();
    if (this.cachedOrigins && now < this.expiresAt) {
      return this.cachedOrigins;
    }

    if (!this.inflightRefresh) {
      this.inflightRefresh = this.refresh().finally(() => {
        this.inflightRefresh = null;
      });
    }

    return this.inflightRefresh;
  }

  private async refresh(): Promise<Set<string>> {
    const rows = await this.db
      .select({ allowedOrigins: tenants.allowedOrigins })
      .from(tenants)
      .where(ne(tenants.routingMode, 'disabled'));

    const nextSet = new Set<string>();
    for (const extra of this.extraOrigins) {
      const normalized = normalizeOrigin(extra);
      if (normalized) nextSet.add(normalized);
    }
    for (const row of rows) {
      for (const origin of row.allowedOrigins) {
        const normalized = normalizeOrigin(origin);
        if (normalized) nextSet.add(normalized);
      }
    }

    this.cachedOrigins = nextSet;
    this.expiresAt = Date.now() + this.ttlMs;
    return nextSet;
  }
}
