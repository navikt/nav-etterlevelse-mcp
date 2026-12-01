import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EtterlevelseApiError } from '../../api/etterlevelseClient.js';
import type { SessionContext } from '../server.js';

// Et risikoscenario kan bare kobles til krav der minst én aktiv versjon har taggen
// «Personvernkonsekvensvurdering». Frakobling skal alltid være mulig.
const isWriteEnabledMock = vi.fn();
vi.mock('../../unleash.js', () => ({
  isWriteEnabled: () => isWriteEnabledMock(),
}));

const { registerEtterlevelseTools } = await import('./etterlevelse.js');

const SCENARIO_ID = '11111111-1111-4111-8111-111111111111';
const PVK_KRAV = [{ kravNummer: 113, kravVersjon: 1, status: 'AKTIV', tagger: ['Personvernkonsekvensvurdering'] }];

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

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    getKravVersjoner: vi.fn().mockResolvedValue(PVK_KRAV),
    linkKravToRisikoscenarioer: vi.fn().mockResolvedValue([{ id: SCENARIO_ID }]),
    removeKravFromRisikoscenario: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function setup(client: unknown) {
  const ctx = {
    mcpAccessToken: 'token',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    etterlevelseClient: client as any,
    tokenData: { lockedDocumentId: 'doc-1', lockedPvkDokumentId: 'pvk-1' },
  } as unknown as SessionContext;
  const server = fakeServer();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerEtterlevelseTools(server as any, ctx);
  return server;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResult = { isError?: boolean; content: Array<{ text: string }> } & Record<string, any>;

async function link(client: ReturnType<typeof fakeClient>, kravnummer: number): Promise<ToolResult> {
  return (await setup(client).invoke('link_krav_to_risikoscenario', {
    kravnummer,
    risikoscenarioIder: [SCENARIO_ID],
  })) as ToolResult;
}

async function unlink(client: ReturnType<typeof fakeClient>, kravnummer: number): Promise<ToolResult> {
  return (await setup(client).invoke('unlink_krav_from_risikoscenario', {
    scenarioId: SCENARIO_ID,
    kravnummer,
  })) as ToolResult;
}

describe('link_krav_to_risikoscenario — bare krav med PVK-tagg', () => {
  beforeEach(() => {
    isWriteEnabledMock.mockReturnValue(true);
  });

  it('kobler krav med aktiv versjon og PVK-tagg', async () => {
    const client = fakeClient();

    const result = await link(client, 113);

    expect(client.getKravVersjoner).toHaveBeenCalledWith(113);
    expect(client.linkKravToRisikoscenarioer).toHaveBeenCalledWith(113, [SCENARIO_ID]);
    expect(result.isError).toBeUndefined();
  });

  it('avviser krav uten PVK-tagg uten å kalle backend', async () => {
    const client = fakeClient({
      getKravVersjoner: vi.fn().mockResolvedValue([
        { kravNummer: 200, kravVersjon: 1, status: 'AKTIV', tagger: ['Sikkerhet'] },
      ]),
    });

    const result = await link(client, 200);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('K200 kan ikke kobles');
    expect(client.linkKravToRisikoscenarioer).not.toHaveBeenCalled();
  });

  it('avviser krav der bare en utgått versjon har PVK-tagg', async () => {
    const client = fakeClient({
      getKravVersjoner: vi.fn().mockResolvedValue([
        { kravNummer: 201, kravVersjon: 1, status: 'UTGAATT', tagger: ['Personvernkonsekvensvurdering'] },
      ]),
    });

    const result = await link(client, 201);

    expect(result.isError).toBe(true);
    expect(client.linkKravToRisikoscenarioer).not.toHaveBeenCalled();
  });

  it('sier fra når kravet ikke finnes', async () => {
    const client = fakeClient({ getKravVersjoner: vi.fn().mockResolvedValue([]) });

    const result = await link(client, 999);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Fant ikke krav K999');
    expect(client.linkKravToRisikoscenarioer).not.toHaveBeenCalled();
  });

  it('avviser når kravet ikke kan hentes', async () => {
    const client = fakeClient({ getKravVersjoner: vi.fn().mockRejectedValue(new Error('nettverksfeil')) });

    const result = await link(client, 113);

    expect(result.isError).toBe(true);
    expect(client.linkKravToRisikoscenarioer).not.toHaveBeenCalled();
  });

  it('forklarer avvisning fra backend når scenarioet har eldre koblinger', async () => {
    const client = fakeClient({
      linkKravToRisikoscenarioer: vi
        .fn()
        .mockRejectedValue(new EtterlevelseApiError('Etterlevelse API svarte 400: x', 400)),
    });

    const result = await link(client, 113);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('eldre koblinger');
  });
});

describe('unlink_krav_from_risikoscenario — ingen PVK-kontroll', () => {
  beforeEach(() => {
    isWriteEnabledMock.mockReturnValue(true);
  });

  it('fjerner kobling uten å sjekke PVK-tagg', async () => {
    const client = fakeClient();

    const result = await unlink(client, 200);

    expect(client.removeKravFromRisikoscenario).toHaveBeenCalledWith(SCENARIO_ID, 200);
    expect(client.getKravVersjoner).not.toHaveBeenCalled();
    expect(result.isError).toBeUndefined();
  });

  it('forklarer avvisning fra backend ved frakobling', async () => {
    const client = fakeClient({
      removeKravFromRisikoscenario: vi
        .fn()
        .mockRejectedValue(new EtterlevelseApiError('Etterlevelse API svarte 400: x', 400)),
    });

    const result = await unlink(client, 200);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('generelScenario: true');
  });
});
