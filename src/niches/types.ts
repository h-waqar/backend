export interface NormalizedLeadData {
  siteSlug: string;
  businessName: string | null;
  submittedAt: Date;
  sourceUrl: string | null;
  notes: string | null;
  customer: {
    name: string;
    contact: string;
    email: string | null;
    extra?: Record<string, unknown>;
  };
  details: Record<string, unknown>;
}

export type PayloadParseResult =
  { ok: true; data: NormalizedLeadData } | { ok: false; message: string };

export interface PayloadProfileDefinition {
  profileKey: string;
  description: string;
  parse: (raw: unknown) => PayloadParseResult;
}

export interface TenantSeedDefinition {
  slug: string;
  niche: string;
  displayName: string;
  payloadProfile: string;
  referencePrefix: string;
  defaultLifecycleStage: 'demo';
  defaultRoutingMode: 'sandbox';
  /** Platform demo hostnames (e.g. demo.v3.cardetailing.hwaqar.me). */
  bootstrapHostnames: string[];
  profile: PayloadProfileDefinition;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title: string;
  color: number;
  fields: DiscordEmbedField[];
  footer: { text: string };
  timestamp: string;
}

export interface DiscordWebhookPayload {
  username: string;
  embeds: DiscordEmbed[];
}

export interface DiscordFormatContext {
  targetEnv: 'sandbox' | 'live';
  isReplay?: boolean;
  tenant: {
    slug: string;
    niche: string;
    displayName: string;
  };
  lead: {
    id: string;
    referenceId: string;
    customerName: string;
    customerContact: string;
    customerEmail: string | null;
    sourceUrl: string | null;
    notes: string | null;
    submittedAt: Date;
    details: Record<string, unknown>;
  };
}

export interface NicheDefinition {
  slug: string;
  displayName: string;
  /** Hostnames dedicated strictly to this niche (e.g. api.cardetailing.hwaqar.me). */
  hosts: string[];
  defaultPayloadProfile: string;
  profiles: PayloadProfileDefinition[];
  tenants: TenantSeedDefinition[];
  formatDiscordEmbed: (ctx: DiscordFormatContext) => DiscordWebhookPayload;
}
