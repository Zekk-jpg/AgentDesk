import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretStore, type Encryptor } from '../src/main/secrets/secretStore';

/** Reversible stand-in for safeStorage: XOR with a key byte, so ciphertext differs from plaintext. */
function fakeEncryptor(options: { available?: boolean; reEncrypt?: boolean } = {}): Encryptor & { encrypts: number } {
  const xor = (buf: Buffer) => Buffer.from(buf.map((b) => b ^ 0x5a));
  const enc = {
    encrypts: 0,
    isAvailable: async () => options.available ?? true,
    encrypt: async (text: string) => {
      enc.encrypts++;
      return xor(Buffer.from(text, 'utf8'));
    },
    decrypt: async (buf: Buffer) => ({ result: xor(buf).toString('utf8'), shouldReEncrypt: options.reEncrypt ?? false })
  };
  return enc;
}

const dirs: string[] = [];
function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-secrets-'));
  dirs.push(dir);
  return path.join(dir, 'secrets.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('SecretStore', () => {
  it('round-trips a secret without writing plaintext to disk', async () => {
    const file = tempFile();
    const store = new SecretStore(file, fakeEncryptor());
    await store.set('provider.openai.api-key', 'sk-very-secret');

    expect(await store.has('provider.openai.api-key')).toBe(true);
    expect(await store.get('provider.openai.api-key')).toBe('sk-very-secret');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('sk-very-secret');
  });

  it('deletes secrets and reports missing ones', async () => {
    const store = new SecretStore(tempFile(), fakeEncryptor());
    expect(await store.get('provider.x')).toBeNull();
    await store.set('provider.x', 'v');
    await store.delete('provider.x');
    expect(await store.has('provider.x')).toBe(false);
    await store.delete('provider.x'); // deleting again is a no-op
  });

  it('refuses to store anything when OS encryption is unavailable', async () => {
    const file = tempFile();
    const store = new SecretStore(file, fakeEncryptor({ available: false }));
    await expect(store.set('provider.x', 'v')).rejects.toThrow(/unavailable/);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('re-encrypts when the OS asks for it', async () => {
    const enc = fakeEncryptor({ reEncrypt: true });
    const store = new SecretStore(tempFile(), enc);
    await store.set('provider.x', 'v');
    expect(await store.get('provider.x')).toBe('v');
    expect(enc.encrypts).toBe(2);
  });

  it('rejects invalid ids and values', async () => {
    const store = new SecretStore(tempFile(), fakeEncryptor());
    await expect(store.set('../etc/passwd', 'v')).rejects.toThrow(/Invalid secret id/);
    await expect(store.set('Provider', 'v')).rejects.toThrow(/Invalid secret id/);
    await expect(store.set('provider.x', '')).rejects.toThrow(/non-empty/);
    await expect(store.has(42 as unknown as string)).rejects.toThrow(/Invalid secret id/);
  });
});
