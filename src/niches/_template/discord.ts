import type { DiscordFormatContext, DiscordWebhookPayload } from '../types.js';

const COLOR_SANDBOX = 0xf59e0b;
const COLOR_LIVE = 0x10b981;

export function formatTemplateDiscordEmbed(ctx: DiscordFormatContext): DiscordWebhookPayload {
  const { targetEnv, isReplay, tenant, lead } = ctx;
  const badge = targetEnv === 'sandbox' ? '[SANDBOX]' : '[LIVE]';
  const replayTag = isReplay ? ' [REPLAY]' : '';

  return {
    username: targetEnv === 'sandbox' ? 'Lead Capture (Sandbox)' : `${tenant.displayName} Leads`,
    embeds: [
      {
        title: `${badge}${replayTag} New Lead — ${tenant.displayName} (#${lead.referenceId})`,
        color: targetEnv === 'sandbox' ? COLOR_SANDBOX : COLOR_LIVE,
        fields: [
          {
            name: 'Customer',
            value: `**Name:** ${lead.customerName}\n**Contact:** ${lead.customerContact}`,
            inline: true,
          },
          ...(lead.notes
            ? [{ name: 'Notes', value: lead.notes.slice(0, 1024), inline: false }]
            : []),
        ],
        footer: {
          text:
            targetEnv === 'sandbox'
              ? `SANDBOX MODE — prospect was NOT notified • ${tenant.niche}/${tenant.slug}`
              : `LIVE MODE • ${tenant.niche}/${tenant.slug}`,
        },
        timestamp: lead.submittedAt.toISOString(),
      },
    ],
  };
}
