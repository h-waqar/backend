import type { TenantNotificationConfig } from '../db/schema.js';

const DISCORD_WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com']);
const DISCORD_WEBHOOK_PATH_REGEX = /^\/api\/webhooks\/(\d{10,22})\/([A-Za-z0-9_-]{16,128})$/;

export interface ParsedDiscordWebhook {
  url: string;
  webhookId: string;
  tokenTail: string;
  maskedLabel: string;
}

/**
 * Strict SSRF guard: only permits HTTPS Discord webhook endpoints with no
 * userinfo, query string, or fragment.
 */
export function parseDiscordWebhookUrl(rawUrl: string): ParsedDiscordWebhook | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (!DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.search !== '' || parsed.hash !== '') return null;

    const match = DISCORD_WEBHOOK_PATH_REGEX.exec(parsed.pathname);
    if (!match) return null;

    const webhookId = match[1]!;
    const token = match[2]!;
    const tokenTail = token.slice(-4);

    return {
      url: `https://${parsed.hostname.toLowerCase()}${parsed.pathname}`,
      webhookId,
      tokenTail,
      maskedLabel: `discord:webhook/${webhookId}/...${tokenTail}`,
    };
  } catch {
    return null;
  }
}

export function isValidDiscordWebhookUrl(rawUrl: string): boolean {
  return parseDiscordWebhookUrl(rawUrl) !== null;
}

export function maskDiscordWebhookUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const parsed = parseDiscordWebhookUrl(rawUrl);
  if (!parsed) return 'discord:webhook/invalid';
  return parsed.maskedLabel;
}

export interface MaskedNotificationConfig {
  discord: {
    liveConfigured: boolean;
    liveDestination: string | null;
    sandboxConfigured: boolean;
    sandboxDestination: string | null;
  };
}

export function maskTenantNotificationConfig(
  config: TenantNotificationConfig | null | undefined,
): MaskedNotificationConfig {
  const live = config?.discord?.liveWebhookUrl ?? null;
  const sandbox = config?.discord?.sandboxWebhookUrl ?? null;
  return {
    discord: {
      liveConfigured: Boolean(live),
      liveDestination: maskDiscordWebhookUrl(live),
      sandboxConfigured: Boolean(sandbox),
      sandboxDestination: maskDiscordWebhookUrl(sandbox),
    },
  };
}
