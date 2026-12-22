import type { AIProviderName } from '@mbb/shared';
import { OpenAIProvider } from './openai-provider';
import { ReplicateProvider } from './replicate';
import type { AIProvider } from './types';

/**
 * Polish-31.0.72 full-refactor: narrowed to the two surviving BYOK
 * providers — OpenAI (static-ad gpt-image-2 + Whisper) and Replicate
 * (ffmpeg / lipsync / audio-trim helpers). Every other provider card
 * is gone; VidLab is platform-level, not BYOK. The registry is
 * retained as an extension point even though it's trivially small.
 */
const registry = new Map<AIProviderName, AIProvider>([
  ['openai', new OpenAIProvider()],
  ['replicate', new ReplicateProvider()],
]);

export function getProvider(name: AIProviderName): AIProvider {
  const p = registry.get(name);
  if (!p) throw new Error(`Unknown AI provider: ${name}`);
  return p;
}

export function registerProvider(provider: AIProvider): void {
  registry.set(provider.name, provider);
}
