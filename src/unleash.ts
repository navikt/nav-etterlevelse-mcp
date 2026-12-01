import { startUnleash, type Unleash } from 'unleash-client';

export const TOGGLE_WRITE_ENABLED = 'nav-etterlevelse-mcp.write-enabled';

let unleashInstance: Unleash | null = null;

// På Nais setter plattformen NAIS_CLUSTER_NAME. Der skal skriving kreve at Unleash svarer ja.
function kjorerPaNais(): boolean {
  return Boolean(process.env.NAIS_CLUSTER_NAME);
}

export async function initUnleash(): Promise<void> {
  const url = process.env.UNLEASH_SERVER_API_URL;
  const token = process.env.UNLEASH_SERVER_API_TOKEN;

  if (!url || !token) {
    console.warn(
      kjorerPaNais()
        ? 'UNLEASH_SERVER_API_URL eller UNLEASH_SERVER_API_TOKEN mangler — skriving er slått av.'
        : 'UNLEASH_SERVER_API_URL eller UNLEASH_SERVER_API_TOKEN mangler — skriving er tillatt lokalt.',
    );
    return;
  }

  try {
    unleashInstance = await startUnleash({
      url: `${url}/api`,
      appName: 'nav-etterlevelse-mcp',
      customHeaders: { Authorization: token },
    });
  } catch (error) {
    console.error('Kunne ikke starte Unleash — skriving er slått av på Nais.', error);
  }
}

export function isWriteEnabled(): boolean {
  if (unleashInstance) return unleashInstance.isEnabled(TOGGLE_WRITE_ENABLED);
  // Unleash mangler, er ikke klar ennå eller feilet ved oppstart. På Nais feiler vi lukket, slik
  // at skriving aldri åpnes ved en feil. Lokalt, uten NAIS_CLUSTER_NAME, er skriving tillatt.
  return !kjorerPaNais();
}
