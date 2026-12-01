import type { NextFunction, Request, Response } from 'express';

// Felles feilhåndtering for Express. Ligger i egen modul slik at den kan testes uten å starte serveren.
export function httpErrorHandler(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  // express.json avviser body over grensen (1 MB) med type entity.too.large og status 413.
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { type?: unknown }).type === 'entity.too.large'
  ) {
    if (req.path === '/mcp/gw') {
      res.status(413).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Request body too large' },
      });
      return;
    }
    res.status(413).json({ error: 'payload_too_large', message: 'Request body too large' });
    return;
  }

  if (
    error instanceof SyntaxError &&
    'status' in error &&
    (error as { status?: number }).status === 400
  ) {
    if (req.path === '/mcp/gw') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    res.status(400).json({ error: 'invalid_json', message: 'Invalid JSON request body' });
    return;
  }

  console.log('Unhandled application error', error);
  if (res.headersSent) {
    return;
  }

  res.status(500).json({
    error: 'internal_server_error',
    message: error instanceof Error ? error.message : 'Unknown error',
  });
}
