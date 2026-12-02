import { beforeEach, describe, expect, test } from 'bun:test';
import {
  claimAutoSummaryJob,
  clearLegacyDeferredSummaries,
  releaseAutoSummaryJob,
} from './autoSummary';

const values = new Map<string, string>();
let storageFull = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (storageFull) throw new DOMException('quota', 'QuotaExceededError');
      values.set(key, value);
    },
    removeItem: (key: string) => values.delete(key),
  },
});

describe('deferred auto-summary markers', () => {
  beforeEach(() => {
    values.clear();
    storageFull = false;
  });

  // Nothing has read this list since #40 removed its consumer, so every
  // deferred or final-pass recording added an id to localStorage for good,
  // and with storage full the write threw inside the end of a recording.
  test('startup clears the old list', () => {
    values.set('meetily:pending-deferred-auto-summaries', JSON.stringify(['old-1', 'old-2']));
    clearLegacyDeferredSummaries();
    expect(values.size).toBe(0);
  });

  test('clearing never throws when storage is unavailable', () => {
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { removeItem: () => { throw new DOMException('denied', 'SecurityError'); } },
    });
    try {
      expect(() => clearLegacyDeferredSummaries()).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original });
    }
  });

  test('claims a terminal task once per committed model configuration', () => {
    const first = { provider: 'ollama' as const, model: 'model-a' };
    const second = { provider: 'ollama' as const, model: 'model-b' };
    expect(claimAutoSummaryJob('task-1', first)).toBe(true);
    expect(claimAutoSummaryJob('task-1', first)).toBe(false);
    expect(claimAutoSummaryJob('task-1', second)).toBe(true);
    releaseAutoSummaryJob('task-1', first);
    expect(claimAutoSummaryJob('task-1', first)).toBe(true);
  });
});
