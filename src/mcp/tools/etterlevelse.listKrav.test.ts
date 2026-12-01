import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '../server.js';

// list_krav med irrelevansFor gir kravlisten et nytt dokument med disse egenskapene ville fått.
const isWriteEnabledMock = vi.fn();
vi.mock('../../unleash.js', () => ({
  isWriteEnabled: () => isWriteEnabledMock(),
}));

const { registerEtterlevelseTools } = await import('./etterlevelse.js');

const KRAV = [
  { kravNummer: 101, relevansFor: [{ code: 'PERSONOPPLYSNINGER', shortName: 'Behandler personopplysninger' }] },
  { kravNummer: 230, relevansFor: [{ code: 'OKONOMISYSTEM', shortName: 'Behandler økonomi' }] },
  {
    kravNummer: 107,
    relevansFor: [
      { code: 'VEDTAKSBEHANDLING', shortName: 'Behandler sak og vedtak' },
      { code: 'PERSONOPPLYSNINGER', shortName: 'Behandler personopplysninger' },
    ],
  },
  { kravNummer: 245, relevansFor: [] },
];

function fakeServer() {
  const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerTool: (name: string, _config: unknown, handler: any) => {
      handlers.set(name, handler);
    },
    invoke: (name: string, args: unknown) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Tool "${name}" ble aldri registrert`);
      return handler(args);
    },
  };
}

function setup(client: unknown) {
  const ctx = {
    mcpAccessToken: 'token',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    etterlevelseClient: client as any,
    tokenData: {},
  } as unknown as SessionContext;
  const server = fakeServer();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerEtterlevelseTools(server as any, ctx);
  return server;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResult = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };

function kravnumre(result: ToolResult): number[] {
  const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
  const items = Array.isArray(payload) ? payload : (payload.data ?? payload.items ?? []);
  return (items as Array<{ kravNummer: number }>).map((k) => k.kravNummer);
}

describe('list_krav — irrelevansFor', () => {
  beforeEach(() => {
    isWriteEnabledMock.mockReturnValue(true);
  });

  it('uten irrelevansFor returneres alle krav fra klienten', async () => {
    const client = { listKrav: vi.fn().mockResolvedValue(KRAV) };

    const result = (await setup(client).invoke('list_krav', {})) as ToolResult;

    expect(result.isError).toBeUndefined();
    expect(kravnumre(result)).toEqual([101, 230, 107, 245]);
  });

  it('filtrerer bort krav der alle relevansFor-koder er irrelevante', async () => {
    const client = { listKrav: vi.fn().mockResolvedValue(KRAV) };

    const result = (await setup(client).invoke('list_krav', {
      irrelevansFor: ['OKONOMISYSTEM', 'VEDTAKSBEHANDLING'],
    })) as ToolResult;

    expect(result.isError).toBeUndefined();
    expect(kravnumre(result)).toEqual([101, 107, 245]);
  });

  it('sender ikke irrelevansFor videre til klienten', async () => {
    const client = { listKrav: vi.fn().mockResolvedValue([]) };

    await setup(client).invoke('list_krav', { irrelevansFor: ['OKONOMISYSTEM'], tagger: ['X'] });

    expect(client.listKrav).toHaveBeenCalledWith({
      etterlevelseDokumentasjonId: undefined,
      relevansFor: undefined,
      tema: undefined,
      tagger: ['X'],
    });
  });

  it('avviser kombinasjon av dokument-ID og irrelevansFor uten å kalle klienten', async () => {
    const client = { listKrav: vi.fn() };

    const result = (await setup(client).invoke('list_krav', {
      etterlevelseDokumentasjonId: 'doc-1',
      irrelevansFor: ['OKONOMISYSTEM'],
    })) as ToolResult;

    expect(result.isError).toBe(true);
    expect(client.listKrav).not.toHaveBeenCalled();
  });
});
