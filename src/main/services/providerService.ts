import type { LocalServerStatus, Provider, ProviderKind } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { ProviderError, type ChatProvider, type ProviderFactory } from '../providers';
import { onlyId, type ModelInfo } from '../providers/modelInfo';
import { ProviderRepository, type ProviderRecord } from '../repositories/providerRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { cleanName } from './appServices';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';
import type { LocalServerManager } from './localServers';

/** What the service needs from the secret store (SecretStore satisfies it). */
export interface SecretAccess {
  get(id: string): Promise<string | null>;
  set(id: string, value: string): Promise<void>;
  has(id: string): Promise<boolean>;
  delete(id: string): Promise<void>;
}

export const providerSecretId = (providerId: string) => `provider.${providerId}.api-key`;

const MODEL_LIST_TIMEOUT_MS = 15_000;
const MAX_COMMAND_LENGTH = 2_000;

/** A start command only makes sense for a server at a base URL the user chose. */
function cleanStartCommand(kind: ProviderKind, value: string | null | undefined): string | null {
  const command = value?.trim() ?? '';
  if (!command) return null;
  if (kind !== 'openai-compatible') throw new UserError('Only local or other OpenAI-compatible providers can have a start command.');
  if (command.length > MAX_COMMAND_LENGTH) throw new UserError('The start command is too long.');
  if (/[\r\n]/.test(command)) throw new UserError('The start command must be a single line.');
  return command;
}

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
  private readonly audit: AuditLog;
  private readonly workspaces: WorkspaceRepository;

  constructor(
    db: Db,
    private readonly secrets: SecretAccess,
    private readonly events: EventSink,
    private readonly factory: ProviderFactory,
    private readonly servers?: LocalServerManager
  ) {
    this.repository = new ProviderRepository(db);
    this.audit = new AuditLog(db, events);
    this.workspaces = new WorkspaceRepository(db);
  }

  private record(provider: Pick<ProviderRecord, 'workspaceId'>, action: string, summary: string, detail: string | null = null): void {
    this.audit.record({ workspaceId: provider.workspaceId, category: 'providers', action, actor: 'user', summary, detail });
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

  /** Adds a provider for one workspace, or a general one when `workspaceId` is left out. */
  async create(input: {
    workspaceId?: string | null;
    kind: ProviderKind;
    name: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    startCommand?: string | null;
  }): Promise<Provider> {
    const workspaceId = input.workspaceId ?? null;
    if (workspaceId && !this.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    const name = cleanName(input.name, 'Provider name');
    const baseUrl = cleanBaseUrl(input.kind, input.baseUrl);
    const startCommand = cleanStartCommand(input.kind, input.startCommand);
    const apiKey = input.apiKey?.trim() ? cleanApiKey(input.apiKey) : null;
    const record = this.repository.create({ workspaceId, kind: input.kind, name, baseUrl, startCommand });
    if (apiKey) {
      try {
        await this.secrets.set(providerSecretId(record.id), apiKey);
      } catch (error) {
        this.repository.delete(record.id); // don't leave a half-made provider behind
        throw error;
      }
    }
    this.events.emit({ type: 'providers.changed' });
    this.record(
      record,
      'provider.added',
      `Added the provider ${name}${apiKey ? ' with an API key' : ''}`,
      [baseUrl && `Address: ${baseUrl}`, startCommand && `Start command: ${startCommand}`].filter(Boolean).join('\n') || null
    );
    return this.withKeyFlag(record);
  }

  async update(id: string, changes: { name?: string; baseUrl?: string | null; startCommand?: string | null }): Promise<Provider> {
    const existing = this.require(id);
    const record = this.repository.update(id, {
      ...(changes.name !== undefined && { name: cleanName(changes.name, 'Provider name') }),
      ...(changes.baseUrl !== undefined && { baseUrl: cleanBaseUrl(existing.kind, changes.baseUrl) }),
      ...(changes.startCommand !== undefined && { startCommand: cleanStartCommand(existing.kind, changes.startCommand) })
    });
    this.events.emit({ type: 'providers.changed' });
    if (existing.name !== record.name) this.record(record, 'provider.renamed', `Renamed the provider ${existing.name} to ${record.name}`);
    if (existing.baseUrl !== record.baseUrl) {
      this.record(record, 'provider.address', `Changed the address of ${record.name}`, record.baseUrl ?? '(default)');
    }
    if (existing.startCommand !== record.startCommand) {
      if (record.startCommand) this.record(record, 'provider.start_command', `Set the start command of ${record.name}`, `$ ${record.startCommand}`);
      else this.record(record, 'provider.start_command', `Removed the start command of ${record.name}`);
    }
    return this.withKeyFlag(record);
  }

  /** Stores a new key, or removes it when `apiKey` is null. */
  async setApiKey(id: string, apiKey: string | null): Promise<Provider> {
    const record = this.require(id);
    if (apiKey === null) await this.secrets.delete(providerSecretId(id));
    else await this.secrets.set(providerSecretId(id), cleanApiKey(apiKey));
    this.events.emit({ type: 'providers.changed' });
    // Never the key itself.
    this.record(record, 'provider.api_key', apiKey === null ? `Removed the API key of ${record.name}` : `Saved a new API key for ${record.name}`);
    return this.withKeyFlag(record);
  }

  /** Agents using this provider keep their settings but can't answer until given another one. */
  async remove(id: string): Promise<void> {
    const record = this.repository.get(id);
    if (!this.repository.delete(id)) return;
    if (record) this.record(record, 'provider.removed', `Removed the provider ${record.name}`);
    this.servers?.stop(id);
    await this.secrets.delete(providerSecretId(id));
    this.events.emit({ type: 'providers.changed' });
    this.events.emit({ type: 'agents.changed' });
  }

  /**
   * Call just before a workspace is removed: its providers go with it (in the database), so
   * their servers are stopped and their keys deleted here.
   */
  async forgetWorkspace(workspaceId: string): Promise<void> {
    const own = this.repository.list().filter((p) => p.workspaceId === workspaceId);
    for (const provider of own) this.servers?.stop(provider.id);
    for (const provider of own) await this.secrets.delete(providerSecretId(provider.id));
    if (own.length > 0) this.events.emit({ type: 'providers.changed' });
  }

  /**
   * Builds a ready-to-use adapter, starting the provider's local server first if it has a start
   * command and isn't answering. Throws UserError/ProviderError with a message for the user.
   */
  async resolve(id: string | null, signal?: AbortSignal): Promise<ChatProvider> {
    if (!id) throw new UserError('This agent has no provider. Click its name above the chat to choose one.');
    const record = this.repository.get(id);
    if (!record) throw new UserError('This agent\'s provider was removed. Click its name above the chat to choose another.');
    if (record.startCommand) await this.servers?.ensureRunning(record, signal);
    const apiKey = await this.secrets.get(providerSecretId(id));
    return this.factory({ kind: record.kind, baseUrl: record.baseUrl, apiKey });
  }

  /** Local servers of the providers that have a start command. */
  async serverStatuses(): Promise<LocalServerStatus[]> {
    const servers = this.servers;
    if (!servers) return [];
    return Promise.all(this.repository.list().filter((r) => r.startCommand).map((r) => servers.status(r)));
  }

  /** Starts a provider's local server (if it isn't answering already) and waits for it. */
  async startServer(id: string): Promise<LocalServerStatus> {
    const record = this.require(id);
    if (!record.startCommand || !this.servers) throw new UserError('This provider has no start command.');
    await this.servers.ensureRunning(record);
    return this.servers.status(record);
  }

  stopServer(id: string): void {
    this.servers?.stop(id);
  }

  serverLog(id: string): string {
    return this.servers?.log(id) ?? '';
  }

  /** Lists the provider's models; doubles as a connection test. */
  async listModels(id: string): Promise<string[]> {
    return this.askForModels(id, (provider, signal) => provider.listModels(signal));
  }

  /** The provider's models with what it says about them. */
  async describeModels(id: string): Promise<ModelInfo[]> {
    return this.askForModels(id, async (provider, signal) =>
      provider.describeModels ? provider.describeModels(signal) : (await provider.listModels(signal)).map(onlyId)
    );
  }

  private async askForModels<T>(id: string, ask: (provider: ChatProvider, signal: AbortSignal) => Promise<T>): Promise<T> {
    const provider = await this.resolve(id);
    try {
      return await ask(provider, AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS));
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
