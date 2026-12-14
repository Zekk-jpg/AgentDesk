import type { Provider, ProviderKind } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { ProviderError, type ChatProvider, type ProviderFactory } from '../providers';
import { ProviderRepository, type ProviderRecord } from '../repositories/providerRepository';
import { cleanName } from './appServices';
import { UserError } from './errors';
import type { EventSink } from './events';

/** What the service needs from the secret store (SecretStore satisfies it). */
export interface SecretAccess {
  get(id: string): Promise<string | null>;
  set(id: string, value: string): Promise<void>;
  has(id: string): Promise<boolean>;
  delete(id: string): Promise<void>;
}

export const providerSecretId = (providerId: string) => `provider.${providerId}.api-key`;

const MODEL_LIST_TIMEOUT_MS = 15_000;

/** Normalizes a base URL; null/empty means "the kind's default". */
function cleanBaseUrl(kind: ProviderKind, value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/\/+$/, '') ?? '';
  if (!trimmed) {
    if (kind === 'openai-compatible') throw new UserError('A base URL is required, e.g. http://localhost:11434/v1');
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UserError(`Not a valid URL: ${trimmed}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError('The base URL must start with http:// or https://');
  return trimmed;
}

function cleanApiKey(value: string): string {
  const key = value.trim();
  if (!key) throw new UserError('The API key is empty.');
  if (/\s/.test(key)) throw new UserError('The API key contains spaces or line breaks.');
  return key;
}

export class ProviderService {
  readonly repository: ProviderRepository;

  constructor(
    db: Db,
    private readonly secrets: SecretAccess,
    private readonly events: EventSink,
    private readonly factory: ProviderFactory
  ) {
    this.repository = new ProviderRepository(db);
  }

  private async withKeyFlag(record: ProviderRecord): Promise<Provider> {
    return { ...record, hasApiKey: await this.secrets.has(providerSecretId(record.id)) };
  }

  async list(): Promise<Provider[]> {
    return Promise.all(this.repository.list().map((r) => this.withKeyFlag(r)));
  }

  private require(id: string): ProviderRecord {
    const record = this.repository.get(id);
    if (!record) throw new UserError('Provider not found.');
    return record;
  }

  async create(input: { kind: ProviderKind; name: string; baseUrl?: string | null; apiKey?: string | null }): Promise<Provider> {
    const name = cleanName(input.name, 'Provider name');
    const baseUrl = cleanBaseUrl(input.kind, input.baseUrl);
    const apiKey = input.apiKey?.trim() ? cleanApiKey(input.apiKey) : null;
    const record = this.repository.create({ kind: input.kind, name, baseUrl });
    if (apiKey) {
      try {
        await this.secrets.set(providerSecretId(record.id), apiKey);
      } catch (error) {
        this.repository.delete(record.id); // don't leave a half-made provider behind
        throw error;
      }
    }
    this.events.emit({ type: 'providers.changed' });
    return this.withKeyFlag(record);
  }

  async update(id: string, changes: { name?: string; baseUrl?: string | null }): Promise<Provider> {
    const existing = this.require(id);
    const record = this.repository.update(id, {
      ...(changes.name !== undefined && { name: cleanName(changes.name, 'Provider name') }),
      ...(changes.baseUrl !== undefined && { baseUrl: cleanBaseUrl(existing.kind, changes.baseUrl) })
    });
    this.events.emit({ type: 'providers.changed' });
    return this.withKeyFlag(record);
  }

  /** Stores a new key, or removes it when `apiKey` is null. */
  async setApiKey(id: string, apiKey: string | null): Promise<Provider> {
    const record = this.require(id);
    if (apiKey === null) await this.secrets.delete(providerSecretId(id));
    else await this.secrets.set(providerSecretId(id), cleanApiKey(apiKey));
    this.events.emit({ type: 'providers.changed' });
    return this.withKeyFlag(record);
  }

  /** Agents using this provider keep their settings but can't answer until given another one. */
  async remove(id: string): Promise<void> {
    if (!this.repository.delete(id)) return;
    await this.secrets.delete(providerSecretId(id));
    this.events.emit({ type: 'providers.changed' });
    this.events.emit({ type: 'agents.changed' });
  }

  /** Builds a ready-to-use adapter. Throws UserError/ProviderError with a message for the user. */
  async resolve(id: string | null): Promise<ChatProvider> {
    if (!id) throw new UserError('This agent has no provider. Choose one in Settings → Agents.');
    const record = this.repository.get(id);
    if (!record) throw new UserError('This agent\'s provider was removed. Choose another in Settings → Agents.');
    const apiKey = await this.secrets.get(providerSecretId(id));
    return this.factory({ kind: record.kind, baseUrl: record.baseUrl, apiKey });
  }

  /** Lists the provider's models; doubles as a connection test. */
  async listModels(id: string): Promise<string[]> {
    const provider = await this.resolve(id);
    try {
      return await provider.listModels(AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw new ProviderError('The provider did not answer in time.');
      throw error;
    }
  }

  /**
   * Earlier versions stored keys under fixed ids (provider.openai.api-key, ...). When there are
   * no providers yet, turn any such key into a provider so the user doesn't have to re-enter it.
   */
  async importLegacyKeys(): Promise<void> {
    if (this.repository.list().length > 0) return;
    const legacy = [
      { id: 'anthropic', kind: 'anthropic', name: 'Anthropic', baseUrl: null },
      { id: 'openai', kind: 'openai', name: 'OpenAI', baseUrl: null },
      { id: 'openrouter', kind: 'openai-compatible', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' }
    ] as const;
    for (const item of legacy) {
      const key = await this.secrets.get(providerSecretId(item.id));
      if (!key) continue;
      await this.create({ kind: item.kind, name: item.name, baseUrl: item.baseUrl, apiKey: key });
      await this.secrets.delete(providerSecretId(item.id));
    }
  }
}
