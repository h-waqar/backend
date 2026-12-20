import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildKeyring,
  decryptChannelSecret,
  encryptChannelSecret,
  SecretDecryptionError,
} from '../../../src/lib/crypto.js';

const KEY_V1 = '1111111111111111111111111111111111111111111111111111111111111111';
const KEY_V2 = '2222222222222222222222222222222222222222222222222222222222222222';
const OTHER_ENV_KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('AES-256-GCM channel secret encryption', () => {
  const aad = {
    tenantId: crypto.randomUUID(),
    channelId: crypto.randomUUID(),
    environment: 'live' as const,
    provider: 'discord' as const,
  };
  const webhookUrl =
    'https://discord.com/api/webhooks/123456789012345678/super-secret-live-token-xyz987654321';

  it('encrypts and decrypts cleanly with matching keyring and AAD', () => {
    const keyring = buildKeyring({ activeVersion: 1, activeKeyRaw: KEY_V1 });
    const encrypted = encryptChannelSecret(webhookUrl, aad, keyring);

    expect(encrypted.nonce.length).toBe(12);
    expect(encrypted.authTag.length).toBe(16);
    expect(encrypted.ciphertext.toString('utf8')).not.toContain('super-secret-live-token');

    const plaintext = decryptChannelSecret(encrypted, aad, keyring);
    expect(plaintext).toBe(webhookUrl);
  });

  it('fails decryption under a different environment key (Neon branch clone isolation)', () => {
    const prodKeyring = buildKeyring({ activeVersion: 1, activeKeyRaw: KEY_V1 });
    const stagingKeyring = buildKeyring({ activeVersion: 1, activeKeyRaw: OTHER_ENV_KEY });

    const encrypted = encryptChannelSecret(webhookUrl, aad, prodKeyring);
    expect(() => decryptChannelSecret(encrypted, aad, stagingKeyring)).toThrow(
      SecretDecryptionError,
    );
  });

  it('fails decryption if ciphertext is copied across tenants or environments (AAD tamper)', () => {
    const keyring = buildKeyring({ activeVersion: 1, activeKeyRaw: KEY_V1 });
    const encrypted = encryptChannelSecret(webhookUrl, aad, keyring);

    expect(() =>
      decryptChannelSecret(encrypted, { ...aad, environment: 'sandbox' }, keyring),
    ).toThrow(SecretDecryptionError);

    expect(() =>
      decryptChannelSecret(encrypted, { ...aad, tenantId: crypto.randomUUID() }, keyring),
    ).toThrow(SecretDecryptionError);
  });

  it('supports zero-downtime key rotation via SECRETS_ENCRYPTION_PREVIOUS_KEYS', () => {
    const oldKeyring = buildKeyring({ activeVersion: 1, activeKeyRaw: KEY_V1 });
    const encryptedV1 = encryptChannelSecret(webhookUrl, aad, oldKeyring);

    const rotatedKeyring = buildKeyring({
      activeVersion: 2,
      activeKeyRaw: KEY_V2,
      previousKeysRaw: { '1': KEY_V1 },
    });

    expect(decryptChannelSecret(encryptedV1, aad, rotatedKeyring)).toBe(webhookUrl);
    const encryptedV2 = encryptChannelSecret(webhookUrl, aad, rotatedKeyring);
    expect(encryptedV2.keyVersion).toBe(2);
    expect(decryptChannelSecret(encryptedV2, aad, rotatedKeyring)).toBe(webhookUrl);
  });
});
