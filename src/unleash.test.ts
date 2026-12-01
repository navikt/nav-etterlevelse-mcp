import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Skriving skal feile lukket på Nais: uten Unleash, før Unleash er klar, og når Unleash feiler.
const startUnleashMock = vi.fn();
vi.mock('unleash-client', () => ({
  startUnleash: (...args: unknown[]) => startUnleashMock(...args),
}));

async function lastModul() {
  vi.resetModules();
  return import('./unleash.js');
}

describe('isWriteEnabled', () => {
  beforeEach(() => {
    startUnleashMock.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('tillater skriving lokalt uten Unleash', async () => {
    vi.stubEnv('NAIS_CLUSTER_NAME', '');
    vi.stubEnv('UNLEASH_SERVER_API_URL', '');
    vi.stubEnv('UNLEASH_SERVER_API_TOKEN', '');
    const { initUnleash, isWriteEnabled } = await lastModul();

    await initUnleash();

    expect(isWriteEnabled()).toBe(true);
    expect(startUnleashMock).not.toHaveBeenCalled();
  });

  it('slår av skriving på Nais når Unleash ikke er konfigurert', async () => {
    vi.stubEnv('NAIS_CLUSTER_NAME', 'prod-gcp');
    vi.stubEnv('UNLEASH_SERVER_API_URL', '');
    vi.stubEnv('UNLEASH_SERVER_API_TOKEN', '');
    const { initUnleash, isWriteEnabled } = await lastModul();

    await initUnleash();

    expect(isWriteEnabled()).toBe(false);
  });

  it('slår av skriving på Nais før Unleash er klar', async () => {
    vi.stubEnv('NAIS_CLUSTER_NAME', 'dev-gcp');
    const { isWriteEnabled } = await lastModul();

    expect(isWriteEnabled()).toBe(false);
  });

  it('slår av skriving på Nais når Unleash ikke starter', async () => {
    vi.stubEnv('NAIS_CLUSTER_NAME', 'dev-gcp');
    vi.stubEnv('UNLEASH_SERVER_API_URL', 'https://unleash.test');
    vi.stubEnv('UNLEASH_SERVER_API_TOKEN', 'token');
    startUnleashMock.mockRejectedValue(new Error('nede'));
    const { initUnleash, isWriteEnabled } = await lastModul();

    await expect(initUnleash()).resolves.toBeUndefined();

    expect(isWriteEnabled()).toBe(false);
  });

  it('følger toggelen når Unleash er klar', async () => {
    vi.stubEnv('NAIS_CLUSTER_NAME', 'dev-gcp');
    vi.stubEnv('UNLEASH_SERVER_API_URL', 'https://unleash.test');
    vi.stubEnv('UNLEASH_SERVER_API_TOKEN', 'token');
    const isEnabled = vi.fn().mockReturnValue(true);
    startUnleashMock.mockResolvedValue({ isEnabled });
    const { initUnleash, isWriteEnabled, TOGGLE_WRITE_ENABLED } = await lastModul();

    await initUnleash();

    expect(isWriteEnabled()).toBe(true);
    expect(isEnabled).toHaveBeenCalledWith(TOGGLE_WRITE_ENABLED);
    isEnabled.mockReturnValue(false);
    expect(isWriteEnabled()).toBe(false);
  });
});
