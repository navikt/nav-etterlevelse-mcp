// Falsk Texas for mcp-compliance i CI. Kjøres aldri på Nais og godtar bare faste testtokens.
//   «bruker» → gyldig brukertoken fra fleet-gateway
//   «app»    → app-token, som serveren skal avvise med 403
//   alt annet → inaktivt token
// Tokenveksling (OBO og M2M) gir et falskt token, slik at verktøykall når backend-klienten
// og feiler der i stedet for i tokenvekslingen.
import { createServer } from 'node:http';

const PORT = Number(process.env.TEXAS_STUB_PORT ?? 7164);
const GATEWAY_CLIENT_ID = process.env.TEXAS_STUB_GATEWAY_CLIENT_ID ?? 'test-fleet-gateway';

function introspect(token) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  if (token === 'bruker') {
    return { active: true, azp: GATEWAY_CLIENT_ID, NAVident: 'Z999999', name: 'Test Testesen', exp };
  }
  if (token === 'app') {
    return { active: true, azp: GATEWAY_CLIENT_ID, idtyp: 'app', roles: ['access_as_application'], exp };
  }
  return { active: false };
}

createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      // Ugyldig body behandles som et inaktivt token.
    }
    const result = req.url?.endsWith('/introspect')
      ? introspect(typeof parsed.token === 'string' ? parsed.token : '')
      : { access_token: 'stub-token', expires_in: 3600, token_type: 'Bearer' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`texas-stub lytter på 127.0.0.1:${PORT}`);
});
