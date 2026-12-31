import { hasScores, readModelInfo, type ModelInfo } from './modelInfo';

/** OpenRouter's public model list. It needs no key, and nothing about the user is sent. */
const CATALOGUE_URL = 'https://openrouter.ai/api/v1/models';
const FRESH_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;

/**
 * Test scores and prices of models, whichever provider they are used from. Fetched only when the
 * consultant compares models; without a connection there are simply no scores.
 */
export class ModelCatalogue {
  private known: ModelInfo[] = [];
  private nextAt = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async models(): Promise<ModelInfo[]> {
    if (Date.now() >= this.nextAt) {
      this.loading ??= this.load().finally(() => (this.loading = null));
      await this.loading;
    }
    return this.known;
  }

  private async load(): Promise<void> {
    try {
      const response = await this.fetchFn(CATALOGUE_URL, { signal: AbortSignal.timeout(TIMEOUT_MS), credentials: 'omit' });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const { data } = (await response.json()) as { data?: unknown };
      const entries = Array.isArray(data) ? data.filter((m): m is { id: string } => typeof (m as { id?: unknown } | null)?.id === 'string') : [];
      const models = entries.map(readModelInfo);
      if (!hasScores(models)) throw new Error('no scores in it');
      this.known = models;
      this.nextAt = Date.now() + FRESH_MS;
    } catch (error) {
      console.warn('[models] the public model list could not be read:', error instanceof Error ? error.message : error);
      this.nextAt = Date.now() + RETRY_MS;
    }
  }
}
