import { and, eq, ne } from 'drizzle-orm';
import type { AppDatabase } from '../db/client.js';
import { tenantDomains, tenants } from '../db/schema.js';
import { normalizeOrigin } from './env.js';

export interface OriginAllowlistOptions {
  db: AppDatabase;
  extraPublicOrigins: readonly string[];
  adminAllowedOrigins: readonly string[];
  allowHttpOrigins: boolean;
  ttlMs?: number;
}

interface CachedOriginState {
  originToTenantId: Map<string, string>;
  extraPublicSet: Set<string>;
}

export class OriginAllowlistCache {
  private cached: CachedOriginState | null = null;
  private expiresAt = 0;
  private inflightRefresh: Promise<CachedOriginState> | null = null;
  private readonly adminOriginSet: Set<string>;
  private readonly ttlMs: number;

  constructor(private readonly options: OriginAllowlistOptions) {
    this.ttlMs = options.ttlMs ?? 30_000;
    this.adminOriginSet = new Set(
      options.adminAllowedOrigins
        .map((origin) => normalizeOrigin(origin, { allowHttp: options.allowHttpOrigins }))
        .filter((origin): origin is string => origin !== null),
    );
  }

  invalidate(): void {
    this.cached = null;
    this.expiresAt = 0;
  }

  /**
   * Verifies that the verified-domain allowlist can be loaded from Postgres.
   */
  async verifyReady(): Promise<boolean> {
    await this.getState();
    return true;
  }

  /**
   * Public lead-capture routes allow verified tenant origins + non-prod extra origins.
   * Requests without an Origin header (curl, server-to-server, healthchecks) pass CORS.
   */
  async isPublicLeadOriginAllowed(origin: string | undefined): Promise<boolean> {
    if (!origin) return true;
    const normalized = normalizeOrigin(origin, { allowHttp: this.options.allowHttpOrigins });
    if (!normalized) return false;

    const state = await this.getState();
    return state.extraPublicSet.has(normalized) || state.originToTenantId.has(normalized);
  }

  /**
   * Admin/portal routes NEVER trust client-controlled tenant origins. Only
   * explicit first-party ADMIN_ALLOWED_ORIGINS (or non-browser requests with no Origin).
   */
  isAdminOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    const normalized = normalizeOrigin(origin, { allowHttp: this.options.allowHttpOrigins });
    if (!normalized) return false;
    return this.adminOriginSet.has(normalized);
  }

  /**
   * Binds a browser Origin header to the exact resolved tenant on public ingestion
   * so one tenant's site cannot submit leads impersonating another tenant.
   */
  async isOriginAuthorizedForTenant(
    origin: string | undefined,
    tenantId: string,
  ): Promise<boolean> {
    if (!origin) return true;
    const normalized = normalizeOrigin(origin, { allowHttp: this.options.allowHttpOrigins });
    if (!normalized) return false;

    const state = await this.getState();
    if (state.extraPublicSet.has(normalized)) return true;

    const ownerTenantId = state.originToTenantId.get(normalized);
    return ownerTenantId === tenantId;
  }

  private async getState(): Promise<CachedOriginState> {
    const now = Date.now();
    if (this.cached && now < this.expiresAt) {
      return this.cached;
    }

    if (!this.inflightRefresh) {
      this.inflightRefresh = this.refresh().finally(() => {
        this.inflightRefresh = null;
      });
    }

    return this.inflightRefresh;
  }

  private async refresh(): Promise<CachedOriginState> {
    const rows = await this.options.db
      .select({
        origin: tenantDomains.origin,
        tenantId: tenantDomains.tenantId,
      })
      .from(tenantDomains)
      .innerJoin(tenants, eq(tenants.id, tenantDomains.tenantId))
      .where(
        and(
          eq(tenantDomains.status, 'verified'),
          ne(tenants.routingMode, 'disabled'),
          ne(tenants.lifecycleStage, 'archived'),
        ),
      );

    const originToTenantId = new Map<string, string>();
    for (const row of rows) {
      const normalized = normalizeOrigin(row.origin, { allowHttp: false });
      if (normalized) {
        originToTenantId.set(normalized, row.tenantId);
      }
    }

    const extraPublicSet = new Set<string>();
    for (const extra of this.options.extraPublicOrigins) {
      const normalized = normalizeOrigin(extra, { allowHttp: this.options.allowHttpOrigins });
      if (normalized) {
        extraPublicSet.add(normalized);
      }
    }

    const nextState: CachedOriginState = { originToTenantId, extraPublicSet };
    this.cached = nextState;
    this.expiresAt = Date.now() + this.ttlMs;
    return nextState;
  }
}
