import { customJsonProvider } from './custom-json.provider';
import { opdsProvider } from './opds.provider';
import { zlibProvider } from './zlib.provider';
import type { BookSourceProvider } from './types';

// 内置源先入 Map，保证列表顺序稳定（opds → zlib → custom-json → 用户注册的源）。
const providers = new Map<string, BookSourceProvider>([
  [opdsProvider.id, opdsProvider],
  [zlibProvider.id, zlibProvider],
  [customJsonProvider.id, customJsonProvider],
]);

export const registerProvider = (provider: BookSourceProvider): void => {
  if (providers.has(provider.id)) {
    throw new Error(`Book source provider already registered: ${provider.id}`);
  }
  providers.set(provider.id, provider);
};

export const getProvider = (id: string): BookSourceProvider => {
  const provider = providers.get(id);
  if (!provider) {
    const ids = Array.from(providers.keys()).join(', ');
    throw new Error(`Unknown book source provider: ${id}. Registered: ${ids}`);
  }
  return provider;
};

export const listProviders = (): BookSourceProvider[] => Array.from(providers.values());
