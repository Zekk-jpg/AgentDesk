import fs from 'node:fs';
import path from 'node:path';

/** OS-level encryption. In the app this is Electron's safeStorage; tests pass a fake. */
export interface Encryptor {
  isAvailable(): Promise<boolean>;
  encrypt(plainText: string): Promise<Buffer>;
  decrypt(cipherText: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

const SECRET_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_SECRET_LENGTH = 16_384;

export function assertSecretId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !SECRET_ID.test(id)) {
    throw new Error('Invalid secret id: use 1-64 lowercase letters, digits, ".", "_" or "-".');
  }
}

/**
 * Stores secrets such as provider API keys, encrypted by the OS (DPAPI on Windows,
 * Keychain on macOS, libsecret/kwallet on Linux). Only ciphertext reaches the disk.
 * If OS encryption is unavailable it refuses to store anything rather than fall back
 * to plain text.
 */
export class SecretStore {
  constructor(
    private readonly filePath: string,
    private readonly encryptor: Encryptor
  ) {}

  async set(id: string, value: string): Promise<void> {
    assertSecretId(id);
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SECRET_LENGTH) {
      throw new Error(`Secret value must be a non-empty string of at most ${MAX_SECRET_LENGTH} characters.`);
    }
    await this.assertAvailable();
    const cipherText = await this.encryptor.encrypt(value);
    const data = this.read();
    data[id] = cipherText.toString('base64');
    this.write(data);
  }

  async get(id: string): Promise<string | null> {
    assertSecretId(id);
    const stored = this.read()[id];
    if (!stored) return null;
    await this.assertAvailable();
    const { result, shouldReEncrypt } = await this.encryptor.decrypt(Buffer.from(stored, 'base64'));
    // The OS key was rotated or upgraded: store the value again under the current key.
    if (shouldReEncrypt) await this.set(id, result);
    return result;
  }

  async has(id: string): Promise<boolean> {
    assertSecretId(id);
    return Boolean(this.read()[id]);
  }

  async delete(id: string): Promise<void> {
    assertSecretId(id);
    const data = this.read();
    if (!(id in data)) return;
    delete data[id];
    this.write(data);
  }

  private async assertAvailable(): Promise<void> {
    if (!(await this.encryptor.isAvailable())) {
      throw new Error('OS-level encryption is unavailable; refusing to store secrets.');
    }
  }

  private read(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }

  private write(data: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}
