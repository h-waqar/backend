import crypto from 'node:crypto';
import type { ChannelEnvironment, ChannelProvider } from '../db/schema.js';

const AES_GCM_ALGO = 'aes-256-gcm';
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;

export class SecretDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretDecryptionError';
  }
}

export interface SecretKeyring {
  activeVersion: number;
  keys: ReadonlyMap<number, Buffer>;
}

export interface ChannelAadInput {
  tenantId: string;
  channelId: string;
  environment: ChannelEnvironment;
  provider: ChannelProvider;
}

export interface EncryptedSecret {
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
  keyVersion: number;
}

/**
 * Parses a 32-byte symmetric key encoded as either 64 hex chars or base64.
 */
export function parseSymmetricKey(raw: string, label = 'SECRETS_ENCRYPTION_KEY'): Buffer {
  const trimmed = raw.trim();
  let buf: Buffer;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex');
  } else {
    buf = Buffer.from(trimmed, 'base64');
  }

  if (buf.length !== KEY_BYTES) {
    throw new Error(
      `${label} must decode to exactly ${KEY_BYTES} bytes (64 hex chars or 32-byte base64).`,
    );
  }
  return buf;
}

export function buildKeyring(input: {
  activeVersion: number;
  activeKeyRaw: string;
  previousKeysRaw?: Record<string, string>;
}): SecretKeyring {
  const keys = new Map<number, Buffer>();
  if (input.previousKeysRaw) {
    for (const [verStr, keyRaw] of Object.entries(input.previousKeysRaw)) {
      const version = Number.parseInt(verStr, 10);
      if (!Number.isInteger(version) || version < 1 || version > 32767) {
        throw new Error(`Invalid key version "${verStr}" in SECRETS_ENCRYPTION_PREVIOUS_KEYS.`);
      }
      keys.set(version, parseSymmetricKey(keyRaw, `SECRETS_ENCRYPTION_PREVIOUS_KEYS[${verStr}]`));
    }
  }

  keys.set(input.activeVersion, parseSymmetricKey(input.activeKeyRaw, 'SECRETS_ENCRYPTION_KEY'));
  return { activeVersion: input.activeVersion, keys };
}

/**
 * Binds ciphertext to tenant + channel + environment + provider so copying
 * ciphertext between rows or environments causes GCM authentication to fail.
 */
export function buildChannelAad(input: ChannelAadInput): Buffer {
  return Buffer.from(
    `${input.tenantId}|${input.channelId}|${input.environment}|${input.provider}`,
    'utf8',
  );
}

export function encryptChannelSecret(
  plaintext: string,
  aadInput: ChannelAadInput,
  keyring: SecretKeyring,
): EncryptedSecret {
  const key = keyring.keys.get(keyring.activeVersion);
  if (!key) {
    throw new Error(`Active encryption key version ${keyring.activeVersion} is missing.`);
  }

  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv(AES_GCM_ALGO, key, nonce, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildChannelAad(aadInput));

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext,
    nonce,
    authTag,
    keyVersion: keyring.activeVersion,
  };
}

export function decryptChannelSecret(
  encrypted: EncryptedSecret,
  aadInput: ChannelAadInput,
  keyring: SecretKeyring,
): string {
  const key = keyring.keys.get(encrypted.keyVersion);
  if (!key) {
    throw new SecretDecryptionError(
      `Encryption key version ${encrypted.keyVersion} is not loaded in this environment.`,
    );
  }

  try {
    const decipher = crypto.createDecipheriv(AES_GCM_ALGO, key, encrypted.nonce, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(buildChannelAad(aadInput));
    decipher.setAuthTag(encrypted.authTag);

    const plaintext = Buffer.concat([
      decipher.update(encrypted.ciphertext),
      decipher.final(),
    ]).toString('utf8');

    return plaintext;
  } catch {
    throw new SecretDecryptionError(
      'Unable to decrypt channel secret with this environment key (wrong key or mismatched AAD).',
    );
  }
}
