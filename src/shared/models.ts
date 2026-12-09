import type { ModelId, ModelInfo } from './types';

// Prices are Anthropic first-party API list prices (USD per million tokens).
// Cache-read price for Haiku 5.5 is assumed at 10% of input; check the pricing page.
export const MODELS: ModelInfo[] = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 (default, cheapest)', inputPerM: 0.10, outputPerM: 0.50, cacheReadPerM: 0.01, estPerHour: 0.07 },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.10, estPerHour: 1.40 },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 (most capable)', inputPerM: 4.0, outputPerM: 20.0, cacheReadPerM: 0.20, estPerHour: 2.80 },
];

export function modelInfo(id: string): ModelInfo {
  return MODELS.find((m) => m.id === id) ?? MODELS[0];
}

export const DEFAULT_MODEL: ModelId = 'claude-haiku-5-5';
