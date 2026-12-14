import { AnthropicProvider } from './anthropic';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { ProviderError, type ChatProvider, type ProviderConfig } from './types';

export * from './types';

export type ProviderFactory = (config: ProviderConfig) => ChatProvider;

/** Builds the adapter for a provider. Throws ProviderError when it can't be used as configured. */
export const createProvider: ProviderFactory = (config) => {
  switch (config.kind) {
    case 'anthropic':
      return new AnthropicProvider(config);
    case 'openai':
      return new OpenAICompatibleProvider({ ...config, requireKey: true });
    case 'openai-compatible':
      if (!config.baseUrl) throw new ProviderError('This provider needs a base URL.');
      return new OpenAICompatibleProvider({ ...config, requireKey: false });
  }
};
