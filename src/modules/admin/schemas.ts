import { z } from 'zod';
import {
  ENABLED_MODULES,
  type DeliveryMode,
  type EnabledModule,
  type OutboxStatus,
  type SiteMode,
} from '../../db/schema.js';
import { isValidIanaTimeZone, normalizeSingleEmail, normalizeSiteOrigin } from '../../lib/env.js';

export const SITE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
export const REFERENCE_PREFIX_PATTERN = /^[A-Z0-9]{2,6}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export const PROMOTE_LIVE_REDIRECT_MESSAGE =
  'Use POST /v1/admin/sites/:slug/promote-live to promote a site to live mode.';

export const uuidParamSchema = z.string().regex(UUID_PATTERN, 'Must be a valid UUID.');

export const siteSlugParamsSchema = z.object({
  slug: z.string().min(1).max(128),
});

export const originIdParamsSchema = z.object({
  slug: z.string().min(1).max(128),
  originId: uuidParamSchema,
});

export const outboxIdParamsSchema = z.object({
  id: uuidParamSchema,
});

const siteNameSchema = z
  .string()
  .refine((value) => !CONTROL_CHAR_PATTERN.test(value), 'Must not contain control characters.')
  .transform((value) => value.trim())
  .refine((value) => value.length >= 1 && value.length <= 160, 'Must be 1 to 160 characters.');

const timezoneSchema = z
  .string()
  .refine(
    isValidIanaTimeZone,
    'Must be a valid canonical IANA time zone (e.g. "America/Chicago", "UTC").',
  );

const demoEmailDailyLimitSchema = z
  .number()
  .int('Must be an integer.')
  .min(1, 'Must be between 1 and 100.')
  .max(100, 'Must be between 1 and 100.');

const enabledModulesSchema = z
  .array(z.enum(ENABLED_MODULES))
  .min(1, 'Must include at least one enabled module.')
  .transform((modules): EnabledModule[] => [...new Set(modules)]);

function parseNullableEmailInput(
  value: string | null | undefined,
  ctx: z.RefinementCtx,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (CONTROL_CHAR_PATTERN.test(value)) {
    ctx.addIssue({
      code: 'custom',
      message: 'Must be a valid single email address.',
    });
    return z.NEVER;
  }
  if (value.trim().length === 0) {
    return null;
  }
  const normalized = normalizeSingleEmail(value);
  if (normalized === null) {
    ctx.addIssue({
      code: 'custom',
      message: 'Must be a valid single email address.',
    });
    return z.NEVER;
  }
  return normalized;
}

const createNotificationEmailSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value, ctx): string | null => {
    const parsed = parseNullableEmailInput(value, ctx);
    return parsed === undefined ? null : parsed;
  });

const patchNotificationEmailSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value, ctx): string | null | undefined => parseNullableEmailInput(value, ctx));

export const createSiteBodySchema = z
  .object({
    slug: z
      .string()
      .regex(
        SITE_SLUG_PATTERN,
        'Must be 3-50 lowercase alphanumeric characters or hyphens, starting and ending with an alphanumeric character.',
      ),
    name: siteNameSchema,
    timezone: timezoneSchema,
    referencePrefix: z
      .string()
      .regex(REFERENCE_PREFIX_PATTERN, 'Must be 2-6 uppercase alphanumeric characters.'),
    notificationEmail: createNotificationEmailSchema,
    demoEmailDailyLimit: demoEmailDailyLimitSchema.default(10),
    enabledModules: enabledModulesSchema.default(['forms']),
  })
  .strict();

const patchModeSchema = z
  .string()
  .superRefine((value, ctx) => {
    if (value === 'live') {
      ctx.addIssue({
        code: 'custom',
        message: PROMOTE_LIVE_REDIRECT_MESSAGE,
      });
      return;
    }
    if (value !== 'demo' && value !== 'disabled') {
      ctx.addIssue({
        code: 'custom',
        message: 'Must be "demo" or "disabled".',
      });
    }
  })
  .transform((value): 'demo' | 'disabled' => value as 'demo' | 'disabled');

export const patchSiteBodySchema = z
  .object({
    name: siteNameSchema.optional(),
    timezone: timezoneSchema.optional(),
    notificationEmail: patchNotificationEmailSchema,
    demoEmailDailyLimit: demoEmailDailyLimitSchema.optional(),
    enabledModules: enabledModulesSchema.optional(),
    mode: patchModeSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasAnyField =
      data.name !== undefined ||
      data.timezone !== undefined ||
      data.notificationEmail !== undefined ||
      data.demoEmailDailyLimit !== undefined ||
      data.enabledModules !== undefined ||
      data.mode !== undefined;

    if (!hasAnyField) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one editable field must be provided.',
      });
    }
  });

export const createOriginBodySchema = z
  .object({
    origin: z.string().transform((raw, ctx): string => {
      const trimmed = raw.trim();
      const hasExplicitPort =
        trimmed.toLowerCase().startsWith('https://') &&
        trimmed.slice('https://'.length).includes(':');
      const normalized = hasExplicitPort ? null : normalizeSiteOrigin(trimmed);
      if (normalized === null) {
        ctx.addIssue({
          code: 'custom',
          message:
            'Must be a valid https://<fqdn> origin with no port, path, query, fragment, or IPv4 literal.',
        });
        return z.NEVER;
      }
      return normalized;
    }),
  })
  .strict();

const deadLetterLimitSchema = z
  .union([z.number(), z.string(), z.undefined()])
  .transform((value, ctx): number => {
    if (value === undefined) return 50;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) return 50;
      if (!/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Must be an integer between 1 and 100.',
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        ctx.addIssue({
          code: 'custom',
          message: 'Must be an integer between 1 and 100.',
        });
        return z.NEVER;
      }
      return parsed;
    }
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      ctx.addIssue({
        code: 'custom',
        message: 'Must be an integer between 1 and 100.',
      });
      return z.NEVER;
    }
    return value;
  });

const deadLetterSiteSlugSchema = z
  .union([z.string(), z.undefined()])
  .transform((value, ctx): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (!SITE_SLUG_PATTERN.test(trimmed)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Must be a valid site slug.',
      });
      return z.NEVER;
    }
    return trimmed;
  });

export const deadLetterQuerySchema = z.object({
  limit: deadLetterLimitSchema,
  siteSlug: deadLetterSiteSlugSchema,
});

export type CreateSiteBody = z.infer<typeof createSiteBodySchema>;
export type PatchSiteBody = z.infer<typeof patchSiteBodySchema>;
export type CreateOriginBody = z.infer<typeof createOriginBodySchema>;
export type DeadLetterQuery = z.infer<typeof deadLetterQuerySchema>;

export interface AdminSiteOriginSummary {
  id: string;
  origin: string;
  createdAt: string;
}

export interface AdminSiteOriginDto {
  id: string;
  siteId: string;
  origin: string;
  createdAt: string;
}

export interface AdminSiteDto {
  id: string;
  slug: string;
  name: string;
  mode: SiteMode;
  timezone: string;
  referencePrefix: string;
  notificationEmail: string | null;
  enabledModules: string[];
  demoEmailDailyLimit: number;
  liveEnabledAt: string | null;
  createdAt: string;
  updatedAt: string;
  origins: AdminSiteOriginSummary[];
  activeTestRecipientCount: number;
}

export interface AdminOutboxItemDto {
  id: string;
  siteId: string;
  siteSlug: string;
  submissionId: string;
  referenceId: string | null;
  deliveryMode: DeliveryMode;
  recipientEmail: string;
  provider: string;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export function formatAdminValidationError(error: z.ZodError): string {
  const promoteIssue = error.issues.find(
    (issue) => issue.message === PROMOTE_LIVE_REDIRECT_MESSAGE,
  );
  if (promoteIssue) {
    return PROMOTE_LIVE_REDIRECT_MESSAGE;
  }

  const first = error.issues[0];
  if (!first) {
    return 'Invalid request parameters.';
  }

  if (first.path.length === 0) {
    return first.message;
  }

  return `${first.path.join('.')}: ${first.message}`;
}
