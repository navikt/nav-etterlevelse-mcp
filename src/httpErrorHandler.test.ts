import { Readable } from 'node:stream';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpErrorHandler } from './httpErrorHandler.js';

// Regresjon: en body over grensen i express.json ga 500 i stedet for 413 (funnet av mcp-compliance).

type FakeRes = { statusCode: number; body: unknown; headersSent: boolean; status(code: number): FakeRes; json(body: unknown): FakeRes };

function fakeRes(): FakeRes {
  return {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

// Kjører ekte express.json, slik at testen bruker samme feilobjekt som serveren får i drift.
async function feilFraJsonParser(body: string, limit: string): Promise<unknown> {
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    method: 'POST',
    url: '/mcp/gw',
  });
  return new Promise((resolve) => {
    express.json({ limit })(req as unknown as Request, {} as Response, (error?: unknown) => resolve(error));
  });
}

function kjor(error: unknown, path: string): FakeRes {
  const res = fakeRes();
  httpErrorHandler(error, { path } as Request, res as unknown as Response, (() => {}) as NextFunction);
  return res;
}

describe('httpErrorHandler', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('svarer 413 med JSON-RPC-feil når body er for stor på /mcp/gw', async () => {
    const error = await feilFraJsonParser(`{"a":"${'x'.repeat(100)}"}`, '10b');
    expect((error as { type?: string }).type).toBe('entity.too.large');

    const res = kjor(error, '/mcp/gw');

    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Request body too large' },
    });
  });

  it('svarer 413 når body er for stor på /mcp', async () => {
    const error = await feilFraJsonParser(`{"a":"${'x'.repeat(100)}"}`, '10b');

    const res = kjor(error, '/mcp');

    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({ error: 'payload_too_large', message: 'Request body too large' });
  });

  it('svarer 400 med -32700 for ugyldig JSON på /mcp/gw', async () => {
    const error = await feilFraJsonParser('{', '1mb');
    expect(error).toBeInstanceOf(SyntaxError);

    const res = kjor(error, '/mcp/gw');

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  });

  it('svarer 500 for andre feil', () => {
    const res = kjor(new Error('noe gikk galt'), '/mcp/gw');

    expect(res.statusCode).toBe(500);
  });
});
