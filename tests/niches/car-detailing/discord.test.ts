import { describe, expect, it } from 'vitest';
import {
  isValidDiscordWebhookUrl,
  maskDiscordWebhookUrl,
  parseDiscordWebhookUrl,
} from '../../../src/lib/webhook-url.js';
import { formatCarDetailingDiscordEmbed } from '../../../src/niches/car-detailing/discord.js';

describe('Discord webhook SSRF validator & masking', () => {
  it('accepts valid discord.com and discordapp.com HTTPS webhook URLs and masks tokens', () => {
    const valid =
      'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456';
    const parsed = parseDiscordWebhookUrl(valid);
    expect(parsed).not.toBeNull();
    expect(parsed?.webhookId).toBe('123456789012345678');
    expect(parsed?.maskedLabel).toBe('discord:webhook/123456789012345678/...3456');
    expect(maskDiscordWebhookUrl(valid)).toBe('discord:webhook/123456789012345678/...3456');

    expect(
      isValidDiscordWebhookUrl(
        'https://discordapp.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456',
      ),
    ).toBe(true);
  });

  it('rejects non-Discord hosts, HTTP, query params, and internal SSRF targets', () => {
    expect(
      isValidDiscordWebhookUrl('http://discord.com/api/webhooks/123456789012/abcdefgh12345678'),
    ).toBe(false);
    expect(
      isValidDiscordWebhookUrl('https://evil.example/api/webhooks/123456789012/abcdefgh12345678'),
    ).toBe(false);
    expect(isValidDiscordWebhookUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(
      isValidDiscordWebhookUrl(
        'https://discord.com/api/webhooks/123456789012345678/abcdefgh12345678?wait=true',
      ),
    ).toBe(false);
    expect(
      isValidDiscordWebhookUrl('https://discord.com/api/webhooks/123456789012/../../admin'),
    ).toBe(false);
  });
});

describe('car-detailing Discord embed formatter', () => {
  const baseLead = {
    id: '00000000-0000-4000-8000-000000000001',
    referenceId: 'DD-2026-7K4M',
    customerName: 'Samira Ali',
    customerContact: '(469) 555-0199',
    customerEmail: null,
    sourceUrl: 'https://detail-doctor.v3.cardetailing.hwaqar.me/',
    notes: 'x'.repeat(1500),
    submittedAt: new Date('2026-12-20T16:00:00.000Z'),
    details: {
      vehicle: { model: '2024 Lexus GX 550', sizeClass: 'Large SUV' },
      scope: {
        tier: 'Full Correction',
        modifiers: ['Engine Bay', 'Glass Coating'],
        estimatedRange: '$900 - $1,100',
      },
      dropoffWindow: 'Friday 9am',
    },
  };

  it('formats [SANDBOX] amber embed with safety footer and safe 1024-char truncation', () => {
    const payload = formatCarDetailingDiscordEmbed({
      targetEnv: 'sandbox',
      tenant: { slug: 'detail-doctor', niche: 'car-detailing', displayName: 'Detail Doctor' },
      lead: baseLead,
    });

    const embed = payload.embeds[0]!;
    expect(embed.title).toContain('[SANDBOX]');
    expect(embed.title).toContain('#DD-2026-7K4M');
    expect(embed.color).toBe(0xf59e0b);
    expect(embed.footer.text).toContain('SANDBOX MODE — prospect was NOT notified');

    const notesField = embed.fields.find((f) => f.name === 'Notes');
    expect(notesField?.value.length).toBeLessThanOrEqual(1024);
  });

  it('formats [LIVE] [REPLAY] emerald embed', () => {
    const payload = formatCarDetailingDiscordEmbed({
      targetEnv: 'live',
      isReplay: true,
      tenant: { slug: 'detail-doctor', niche: 'car-detailing', displayName: 'Detail Doctor' },
      lead: baseLead,
    });

    const embed = payload.embeds[0]!;
    expect(embed.title).toContain('[LIVE] [REPLAY]');
    expect(embed.color).toBe(0x10b981);
    expect(embed.footer.text).toContain('LIVE MODE');
  });
});
