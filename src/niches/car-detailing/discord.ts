import type { DiscordEmbedField, DiscordFormatContext, DiscordWebhookPayload } from '../types.js';

const COLOR_SANDBOX = 0xf59e0b; // Amber
const COLOR_LIVE = 0x10b981; // Emerald

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export function formatCarDetailingDiscordEmbed(ctx: DiscordFormatContext): DiscordWebhookPayload {
  const { targetEnv, isReplay, tenant, lead } = ctx;
  const details = asRecord(lead.details);
  const vehicle = asRecord(details.vehicle);
  const scope = asRecord(details.scope);
  const customerExtra = asRecord(details.customerExtra);

  const badge = targetEnv === 'sandbox' ? '[SANDBOX]' : '[LIVE]';
  const replayTag = isReplay ? ' [REPLAY]' : '';

  const customerLines = [`**Name:** ${lead.customerName}`, `**Contact:** ${lead.customerContact}`];
  if (lead.customerEmail) {
    customerLines.push(`**Email:** ${lead.customerEmail}`);
  }
  const preferredChannel = asString(customerExtra.preferredChannel);
  if (preferredChannel) {
    customerLines.push(`**Preferred:** ${preferredChannel}`);
  }

  const vehicleLines: string[] = [];
  const model = asString(vehicle.model);
  if (model) vehicleLines.push(`**Model:** ${model}`);
  const sizeClass = asString(vehicle.sizeClass);
  if (sizeClass) vehicleLines.push(`**Size:** ${sizeClass}`);
  const ownership = asString(vehicle.ownership);
  if (ownership) vehicleLines.push(`**Ownership:** ${ownership}`);

  const scopeLines: string[] = [];
  const singleService = asString(scope.service);
  if (singleService) scopeLines.push(`**Service:** ${singleService}`);

  const services = asStringArray(scope.services);
  if (services.length > 0) scopeLines.push(`**Services:** ${services.join(', ')}`);

  const tier = asString(scope.tier);
  if (tier) scopeLines.push(`**Tier:** ${tier}`);

  const modifiers = asStringArray(scope.modifiers);
  if (modifiers.length > 0) scopeLines.push(`**Modifiers:** ${modifiers.join(', ')}`);

  const estimatedRange = asString(scope.estimatedRange);
  if (estimatedRange) scopeLines.push(`**Estimate:** ${estimatedRange}`);

  const disciplines = asStringArray(scope.disciplines);
  if (disciplines.length > 0) scopeLines.push(`**Disciplines:** ${disciplines.join(', ')}`);

  const targetFinish = asString(scope.targetFinish);
  if (targetFinish) scopeLines.push(`**Target Finish:** ${targetFinish}`);

  const fields: DiscordEmbedField[] = [
    { name: 'Customer', value: truncate(customerLines.join('\n'), 1024), inline: true },
  ];

  if (vehicleLines.length > 0) {
    fields.push({ name: 'Vehicle', value: truncate(vehicleLines.join('\n'), 1024), inline: true });
  }

  if (scopeLines.length > 0) {
    fields.push({
      name: 'Requested Scope',
      value: truncate(scopeLines.join('\n'), 1024),
      inline: false,
    });
  }

  const dropoffWindow = asString(details.dropoffWindow);
  if (dropoffWindow) {
    fields.push({
      name: 'Drop-off Window',
      value: truncate(dropoffWindow, 1024),
      inline: true,
    });
  }

  if (lead.notes) {
    fields.push({ name: 'Notes', value: truncate(lead.notes, 1024), inline: false });
  }

  if (lead.sourceUrl) {
    fields.push({ name: 'Source', value: truncate(lead.sourceUrl, 1024), inline: false });
  }

  const footerText =
    targetEnv === 'sandbox'
      ? `SANDBOX MODE — prospect was NOT notified • ${tenant.niche}/${tenant.slug}`
      : `LIVE MODE • ${tenant.niche}/${tenant.slug}`;

  return {
    username: targetEnv === 'sandbox' ? 'Lead Capture (Sandbox)' : `${tenant.displayName} Leads`,
    embeds: [
      {
        title: truncate(
          `${badge}${replayTag} New Lead — ${tenant.displayName} (#${lead.referenceId})`,
          256,
        ),
        color: targetEnv === 'sandbox' ? COLOR_SANDBOX : COLOR_LIVE,
        fields,
        footer: { text: footerText },
        timestamp: lead.submittedAt.toISOString(),
      },
    ],
  };
}
