import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';
import { EtterlevelseApiError } from '../../api/etterlevelseClient.js';
import { authStore } from '../../auth/store.js';
import { config } from '../../config.js';
import { instrumentedRegisterTool } from '../instrumentedRegisterTool.js';
import {
  etterlevelseWritesTotal,
  etterlevelseDocsCreatedTotal,
  pvkOperationsTotal,
  skGjennomgangTotal,
  skReviewBeginTotal,
  skReviewWriteOutcomeTotal,
} from '../../metrics.js';
import type { SessionContext } from '../server.js';
import { userKeyFor, workSessionTracker } from '../workSessionTracker.js';
import { isWriteEnabled } from '../../unleash.js';
import { erPvkKrav, PVK_TAGG } from './pvkKravRegel.js';
import { erRelevantKrav } from './kravRelevans.js';

const etterlevelseFrontendUrl = config.api.etterlevelseFrontendUrl;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractArray<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) {
    return payload as T[];
  }
  if (!isRecord(payload)) {
    return [];
  }
  for (const key of ['content', 'items', 'data', 'results']) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) {
      return candidate as T[];
    }
  }
  return [];
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return String(value);
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const personalDataFields = new Set([
  'changeStamp',
  'lastModifiedBy',
  'createdBy',
  'navIdent',
  'ansvarlig',
]);

function stripPersonalData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripPersonalData);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !personalDataFields.has(key))
        .map(([key, val]) => [key, stripPersonalData(val)]),
    );
  }
  return value;
}

function toolResult(data: unknown) {
  const stripped = stripPersonalData(data);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(stripped, null, 2) }],
    structuredContent:
      stripped && typeof stripped === 'object' && !Array.isArray(stripped)
        ? (stripped as Record<string, unknown>)
        : { data: stripped },
  };
}

function toolError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error('MCP tool error', error);
  return {
    content: [{ type: 'text' as const, text: `Feil: ${message}` }],
    isError: true,
  };
}

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

// Egne annotasjoner for verktøy som sletter data permanent. MCP-spesifikasjonen
// definerer annotasjoner som hint, ikke håndhevede sikkerhetsgarantier — men klienter
// som viser/bruker dem (f.eks. for ekstra bekreftelse) bør få riktig signal her.
const destructiveWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const irrelevansForCodes = [
  'PERSONOPPLYSNINGER',
  'INTERN_SKJERMFLATE',
  'EKSTERN_SKJERMFLATE',
  'EGETUTVIKLETSYSTEM',
  'VEDTAKSBEHANDLING',
  'OKONOMISYSTEM',
] as const;

// relevansFor kommer fra GraphQL som [{ code, shortName }]. Regelen sammenligner bare kodene.
function relevansForKoder(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (isRecord(entry) && typeof entry.code === 'string') return [entry.code];
    return [];
  });
}

// Følger frontend sin etterlevelseDokumentasjonToDomainToObject nøyaktig.
// Frontend sletter kun disse 7 feltene — alt annet (inkl. versjonHistorikk)
// sendes tilbake i PUT og lagres av backend.
export const etterlevelseDokumentasjonReadOnlyFields = [
  'changeStamp',       // frontend sletter
  'version',           // frontend sletter (optimistic locking)
  'teamsData',         // frontend sletter (teams-UUIDs brukes fra `teams`-feltet)
  'resourcesData',     // frontend sletter (navIdents brukes fra `resources`-feltet)
  'behandlinger',      // frontend sletter (UUIDs brukes fra `behandlingIds`)
  'dpBehandlinger',    // frontend sletter (UUIDs brukes fra `dpBehandlingIds`)
  'ardoqSystemData',   // frontend sletter (IDs brukes fra `ardoqSystemIds`)
  // Beregnede felter backend uansett ignorerer fra request:
  'hasCurrentUserAccess',
  'hasCurrentUser',
  'produktOmradetData',
] as const;

const varslingsadresseSchema = z.object({
  adresse: z.string().min(1).describe('Slack-kanal-ID, Slack-bruker-ID eller e-postadresse'),
  type: z.enum(['SLACK', 'SLACK_USER', 'EPOST']).describe('SLACK: kanal, SLACK_USER: enkeltperson, EPOST: e-post'),
});

const ytterligereEgenskaperDescription =
  'DPIA-triggende egenskaper (koder fra backend-codelisten YTTERLIGERE_EGENSKAPER). ' +
  'Hent de gyldige kodene med get_ytterligere_egenskaper_koder før du setter feltet — kodene ' +
  'er data i backend og kan ikke antas. Ugyldig kode gir de gyldige kodene i feilmeldingen.';

// Nøkkel for sesjonssporet etterlevelse-version — se knownEtterlevelseVersions i McpTokenData.
function etterlevelseVersionKey(
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
): string {
  return `${etterlevelseDokumentasjonId}::K${kravNummer}.${kravVersjon}`;
}

// Slår opp sist kjente version for dette kravet i denne sesjonen (satt av en tidligere
// lesing eller skriving). Brukes som expectedVersion for klientside optimistisk låsing i
// writeSuksesskriterium/writeKravStatus, uten at agenten selv må huske/oppgi den.
function getKnownEtterlevelseVersion(
  ctx: SessionContext,
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
): number | undefined {
  const key = etterlevelseVersionKey(etterlevelseDokumentasjonId, kravNummer, kravVersjon);
  return ctx.tokenData.knownEtterlevelseVersions?.[key];
}

// Oppdaterer sesjonens sist kjente version for dette kravet, hentet fra en lese- eller
// skriveresponsens `version`-felt. Kalles etter enhver GET/PUT/POST mot en enkelt
// etterlevelse, slik at påfølgende skrivinger i samme sesjon (også mot samme krav som
// nettopp ble skrevet) sammenlignes mot riktig, oppdatert version — ikke en utdatert
// verdi fra en tidligere lesing.
//
// Muterer ctx.tokenData direkte (i stedet for authStore.updateMcpToken): i produksjon er
// ctx.tokenData samme objektreferanse som ligger i authStore (se getMcpToken), så
// mutasjonen er synlig for senere kall i samme sesjon uten en ekstra oppslags-runde. Dette
// er en lavrisiko cache (feil her gir i verste fall en unødvendig avvist skriving, ikke et
// sikkerhetsproblem), så vi trenger ikke authStore sin TTL/utløps-validering her.
function recordKnownEtterlevelseVersion(
  ctx: SessionContext,
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
  record: unknown,
): void {
  if (!isRecord(record) || typeof record.version !== 'number') {
    return;
  }
  const key = etterlevelseVersionKey(etterlevelseDokumentasjonId, kravNummer, kravVersjon);
  ctx.tokenData.knownEtterlevelseVersions = {
    ...ctx.tokenData.knownEtterlevelseVersions,
    [key]: record.version,
  };
}

// Levetid for et reviewToken fra begin_sk_review. Tokenet er engangsbruk (konsumeres av en
// vellykket write_suksesskriterium), men får en kort utløpstid som hygiene i tilfelle
// agenten aldri fullfører skrivingen (bruker hopper over, avbryter sesjonen, e.l.).
const skReviewTokenTtlMs = 45 * 60 * 1000;

type SkGjennomgangHendelse =
  'presentert' | 'presentert_paa_nytt' | 'forlatt' | 'skrevet_g' | 'skrevet_r' | 'omskrevet_i_okt';

function countSkGjennomgang(kravNummer: number, suksesskriterieId: number, hendelse: SkGjennomgangHendelse): void {
  skGjennomgangTotal.inc({
    kravnummer: String(kravNummer),
    suksesskriterium_id: String(suksesskriterieId),
    hendelse,
  });
}

// Et ubrukt token som erstattes av begin_sk_review, ble aldri skrevet. Gjelder det samme SK,
// ble SK-et presentert på nytt (ny runde eller utløpt token). Gjelder det et annet SK, ble det
// forlatt (H, eller brukeren ga opp). Et token som aldri erstattes, telles ikke.
function countReplacedSkReviewToken(
  previous: SessionContext['tokenData']['activeSkReviewToken'],
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
  suksesskriterieId: number,
): void {
  if (!previous) return;
  const sameSk =
    previous.etterlevelseDokumentasjonId === etterlevelseDokumentasjonId &&
    previous.kravNummer === kravNummer &&
    previous.kravVersjon === kravVersjon &&
    previous.suksesskriterieId === suksesskriterieId;
  countSkGjennomgang(previous.kravNummer, previous.suksesskriterieId, sameSk ? 'presentert_paa_nytt' : 'forlatt');
}

// Utsteder et nytt engangs-reviewToken bundet til ETT bestemt suksesskriterium, og lagrer
// det på sesjonen. Overskriver et evt. ubrukt tidligere token — kun ett aktivt review om
// gangen per sesjon er meningsfullt, siden gjennomgangen uansett er sekvensiell (ett SK om
// gangen).
function issueSkReviewToken(
  ctx: SessionContext,
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
  suksesskriterieId: number,
): string {
  const token = randomBytes(24).toString('base64url');
  ctx.tokenData.activeSkReviewToken = {
    token,
    etterlevelseDokumentasjonId,
    kravNummer,
    kravVersjon,
    suksesskriterieId,
    expiresAt: Date.now() + skReviewTokenTtlMs,
  };
  return token;
}

// Validerer et reviewToken oppgitt til write_suksesskriterium mot sesjonens aktive token.
// Returnerer en "lærende" feilmelding (toolError) som forklarer agenten hva som gikk galt
// og hvordan den kommer videre, i stedet for en generisk avvisning. Konsumerer IKKE tokenet
// selv — det gjøres eksplisitt av kalleren først når skrivingen faktisk lykkes.
function validateSkReviewToken(
  ctx: SessionContext,
  reviewToken: string,
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
  suksesskriterieId: number,
): { ok: true } | { ok: false; error: ReturnType<typeof toolError>; outcome: string } {
  const active = ctx.tokenData.activeSkReviewToken;

  if (!active) {
    return {
      ok: false,
      outcome: 'missing_token',
      error: toolError(
        `Kall begin_sk_review(kravNummer=${kravNummer}, kravVersjon=${kravVersjon}, ` +
          `suksesskriterieId=${suksesskriterieId}) først, vis "presentasjon" til brukeren, ` +
          'og vent på G/H/R.',
      ),
    };
  }

  if (active.token !== reviewToken || active.expiresAt <= Date.now()) {
    return {
      ok: false,
      outcome: 'invalid_token',
      error: toolError(
        'Dette suksesskriteriet er allerede skrevet i denne runden, eller reviewToken er ' +
          'utløpt/ugyldig. Kall begin_sk_review på nytt hvis brukeren vil (re)vurdere dette SK-et.',
      ),
    };
  }

  if (
    active.etterlevelseDokumentasjonId !== etterlevelseDokumentasjonId ||
    active.kravNummer !== kravNummer ||
    active.kravVersjon !== kravVersjon ||
    active.suksesskriterieId !== suksesskriterieId
  ) {
    return {
      ok: false,
      outcome: 'mismatched_sk',
      error: toolError(
        `Tokenet gjelder K${active.kravNummer}.${active.kravVersjon} SK${active.suksesskriterieId}, ` +
          `ikke K${kravNummer}.${kravVersjon} SK${suksesskriterieId}. Kall begin_sk_review for det ` +
          'suksesskriteriet du faktisk skal skrive.',
      ),
    };
  }

  return { ok: true };
}

// Validerer OG reserverer (fjerner) et reviewToken atomisk — synkront, uten noen `await`
// mellom sjekk og fjerning. Dette er nødvendig fordi to samtidige write_suksesskriterium-kall
// (f.eks. agenten feilaktig fyrer av flere skrivinger uten å vente) ellers begge kunne bestå
// en ren lese-validering før noen av dem rakk å konsumere tokenet — siden konsumering tidligere
// skjedde først etter en asynkron backend-skriving. Ved å reservere før vi awaiter noe som helst,
// kan kun ÉN av to samtidige kall lykkes med samme token; JS er single-threaded, så det finnes
// intet interleaving-punkt mellom sjekk og fjerning her. Returnerer en `release`-funksjon som
// kalleren MÅ kalle hvis skrivingen etterpå feiler (f.eks. UTGAATT-krav, backend-feil), slik at
// brukeren kan prøve på nytt uten å måtte kalle begin_sk_review på nytt.
function reserveSkReviewToken(
  ctx: SessionContext,
  reviewToken: string,
  etterlevelseDokumentasjonId: string,
  kravNummer: number,
  kravVersjon: number,
  suksesskriterieId: number,
): { ok: true; release: () => void } | { ok: false; error: ReturnType<typeof toolError>; outcome: string } {
  const validation = validateSkReviewToken(
    ctx,
    reviewToken,
    etterlevelseDokumentasjonId,
    kravNummer,
    kravVersjon,
    suksesskriterieId,
  );
  if (!validation.ok) {
    return validation;
  }

  const reserved = ctx.tokenData.activeSkReviewToken;
  ctx.tokenData.activeSkReviewToken = undefined;

  return {
    ok: true,
    release: () => {
      // Gjenopprett kun hvis ingen nyere begin_sk_review har lagt inn et annet token i
      // mellomtiden — ellers ville vi risikere å overskrive en påfølgende, gyldig reservasjon.
      if (!ctx.tokenData.activeSkReviewToken) {
        ctx.tokenData.activeSkReviewToken = reserved;
      }
    },
  };
}

export function requireDocumentLock(ctx: SessionContext, targetDocumentId?: string) {
  const { lockedDocumentId, lockedDocumentTitle } = ctx.tokenData;
  if (!lockedDocumentId) {
    return toolError(
      'Ingen dokumentlås aktiv. Kall lock_document(etterlevelseDokumentasjonId) først.',
    );
  }
  if (targetDocumentId && lockedDocumentId !== targetDocumentId) {
    return toolError(
      `Sesjonen er låst til "${lockedDocumentTitle ?? lockedDocumentId}". ` +
        'Kall lock_document på nytt hvis du vil bytte dokument.',
    );
  }
  return null;
}

export function requireWriteEnabled() {
  if (!isWriteEnabled()) {
    return toolError(
      'Skriveoperasjoner er deaktivert via feature-toggle (nav-etterlevelse-mcp.write-enabled). ' +
        'Kontakt team dab for å aktivere skriving.',
    );
  }
  return null;
}

export function sanitizeEtterlevelseDokumentasjonForUpdate(document: unknown): Record<string, unknown> {
  if (!isRecord(document)) {
    throw new Error('Etterlevelsesdokumentasjonen kunne ikke leses som et objekt.');
  }

  const cleaned: Record<string, unknown> = { ...document };
  for (const field of etterlevelseDokumentasjonReadOnlyFields) {
    delete cleaned[field];
  }

  if (Array.isArray(cleaned.irrelevansFor)) {
    cleaned.irrelevansFor = cleaned.irrelevansFor
      .map((value) => {
        if (typeof value === 'string') {
          return value;
        }
        if (isRecord(value)) {
          return asString(value.code);
        }
        return undefined;
      })
      .filter((value): value is string => Boolean(value));
  }

  return cleaned;
}

export type EtterlevelseWriteType = 'created' | 'revised';

// Skiller førstegangsskriving fra revisjon av et suksesskriterium — brukt som
// write_type-label på etterlevelse_writes_total (proxy for hvilke krav som
// tiltrekker mest iterasjon/vanskelighetsgrad).
export function determineWriteType(
  existingSKBs: Array<Record<string, unknown>>,
  suksesskriterieId: unknown,
): EtterlevelseWriteType {
  const targetId = Number(suksesskriterieId);
  const oldSKB = existingSKBs.find((e) => Number(e.suksesskriterieId) === targetId);
  const hadBegrunnelse = Boolean(oldSKB && typeof oldSKB.begrunnelse === 'string' && oldSKB.begrunnelse);
  return hadBegrunnelse ? 'revised' : 'created';
}

function stripHtml(html: string): string {
  // Bruk split-på-vinkelparentes for å garantere at ingen '<'-tegn overlever
  // (CodeQL CWE-116 / incomplete-multi-char-sanitization)
  const chunks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|li|ul|ol|h[1-6])[^>]*>/gi, '\n')
    .split('<');
  const textChunks: string[] = [chunks[0]];
  for (let i = 1; i < chunks.length; i++) {
    const closeIdx = chunks[i].indexOf('>');
    if (closeIdx >= 0) {
      textChunks.push(chunks[i].slice(closeIdx + 1));
    }
  }
  return textChunks
    .join('')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '')
    .replace(/&gt;/g, '')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function wordWrap(text: string, width: number, indent = ''): string {
  return text
    .split('\n')
    .flatMap((paragraph) => {
      if (paragraph.trim() === '') {
        return [''];
      }

      const words = paragraph.split(/\s+/);
      const lines: string[] = [];
      let current = indent;

      for (const word of words) {
        if (current.length + word.length + 1 > width && current.trim() !== '') {
          lines.push(current.trimEnd());
          current = indent + word;
        } else {
          current += (current === indent ? '' : ' ') + word;
        }
      }

      if (current.trim()) {
        lines.push(current.trimEnd());
      }

      return lines;
    })
    .join('\n');
}

function boxSection(title: string, content: string, width = 76): string {
  const barLen = Math.max(0, width - title.length - 4);
  const bar = '─'.repeat(barLen);
  const wrapped = wordWrap(content, width - 4, '  ');
  const lines = wrapped
    .split('\n')
    .map((line) => `│${line.padEnd(width - 2)}│`)
    .join('\n');
  return `┌─ ${title} ${bar}┐\n${lines}\n└${'─'.repeat(width - 2)}┘`;
}

function cleanText(value: unknown, fallback = ''): string {
  const text = asString(value);
  return text ? stripHtml(text).trim() : fallback;
}

function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function formatScalar(value: unknown): string | undefined {
  if (typeof value === 'boolean') {
    return value ? 'Ja' : 'Nei';
  }

  const number = asNumber(value);
  if (number !== undefined) {
    return String(number);
  }

  const text = asString(value);
  if (!text) {
    return undefined;
  }

  const sanitized = stripHtml(text).trim();
  return sanitized || undefined;
}

function formatField(label: string, value: unknown): string | null {
  const formatted = formatScalar(value);
  return formatted ? `${label}: ${formatted}` : null;
}

function formatListField(label: string, values: Array<string | undefined> | undefined): string | null {
  const items = (values ?? [])
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return items.length > 0 ? `${label}: ${items.join(', ')}` : null;
}

function normalizeRisikoscenario(raw: unknown) {
  const scenario = isRecord(raw) ? raw : {};
  return {
    id: asString(scenario.id) ?? '',
    navn: cleanText(scenario.navn ?? scenario.name, 'Uten navn'),
    beskrivelse: cleanText(scenario.beskrivelse),
    generelScenario: typeof scenario.generelScenario === 'boolean' ? scenario.generelScenario : undefined,
    sannsynlighetsNivaa: asNumber(scenario.sannsynlighetsNivaa),
    sannsynlighetsNivaaBegrunnelse: cleanText(scenario.sannsynlighetsNivaaBegrunnelse),
    konsekvensNivaa: asNumber(scenario.konsekvensNivaa),
    konsekvensNivaaBegrunnelse: cleanText(scenario.konsekvensNivaaBegrunnelse),
    sannsynlighetsNivaaEtterTiltak: asNumber(scenario.sannsynlighetsNivaaEtterTiltak),
    konsekvensNivaaEtterTiltak: asNumber(scenario.konsekvensNivaaEtterTiltak),
    nivaaBegrunnelseEtterTiltak: cleanText(scenario.nivaaBegrunnelseEtterTiltak),
    ingenTiltak: typeof scenario.ingenTiltak === 'boolean' ? scenario.ingenTiltak : undefined,
    relevanteKravNummer: Array.isArray(scenario.relevanteKravNummer)
      ? (scenario.relevanteKravNummer as unknown[])
          .map((k) => {
            // API returnerer IKravReference-objekter: { kravNummer, navn }
            if (isRecord(k) && k.kravNummer !== undefined) return asNumber(k.kravNummer);
            // Fallback: tall eller streng direkte
            return asNumber(k) ?? (typeof k === 'string' ? parseInt(k, 10) || k : null);
          })
          .filter((k): k is number | string => k !== null && k !== undefined)
      : [],
    tiltakIds: Array.isArray(scenario.tiltakIds)
      ? (scenario.tiltakIds as unknown[]).map((id) => asString(id)).filter(Boolean)
      : [],
  };
}

function formatRisikoscenarioSection(raw: unknown, index?: number): string {
  const scenario = normalizeRisikoscenario(raw);
  const title =
    index !== undefined ? `RISIKOSCENARIO ${index}` : scenario.navn || 'RISIKOSCENARIO';
  const lines = [
    formatField('Id', scenario.id),
    formatField('Navn', scenario.navn),
    scenario.generelScenario !== undefined
      ? formatField('Type', scenario.generelScenario ? 'Øvrig (uten kravkobling)' : 'Krav-koblet')
      : null,
    formatField('Beskrivelse', scenario.beskrivelse || '(tom)'),
    formatField('Sannsynlighet', scenario.sannsynlighetsNivaa),
    formatField('Begrunnelse sannsynlighet', scenario.sannsynlighetsNivaaBegrunnelse),
    formatField('Konsekvens', scenario.konsekvensNivaa),
    formatField('Begrunnelse konsekvens', scenario.konsekvensNivaaBegrunnelse),
    formatField('Sannsynlighet etter tiltak', scenario.sannsynlighetsNivaaEtterTiltak),
    formatField('Konsekvens etter tiltak', scenario.konsekvensNivaaEtterTiltak),
    formatField('Begrunnelse etter tiltak', scenario.nivaaBegrunnelseEtterTiltak),
    formatField('Ingen tiltak', scenario.ingenTiltak),
    scenario.relevanteKravNummer.length > 0
      ? formatField('Relevante krav', scenario.relevanteKravNummer.join(', '))
      : scenario.generelScenario === false
        ? formatField('Relevante krav', '(ikke tilgjengelig via GET — synlig i link_krav_to_risikoscenario-respons)')
        : null,
    scenario.tiltakIds.length > 0
      ? formatField('Tiltak', scenario.tiltakIds.join(', '))
      : null,
  ].filter((line): line is string => Boolean(line));

  return boxSection(title, lines.join('\n'));
}

function normalizeTiltak(raw: unknown) {
  const tiltak = isRecord(raw) ? raw : {};
  // API returnerer risikoscenarioIds (plural, array) — singular-feltet er typisk tomt
  const risikoscenarioId =
    asString(tiltak.risikoscenarioId) ||
    (Array.isArray(tiltak.risikoscenarioIds) && tiltak.risikoscenarioIds.length > 0
      ? asString(tiltak.risikoscenarioIds[0])
      : '') ||
    '';
  return {
    id: asString(tiltak.id) ?? '',
    risikoscenarioId,
    risikoscenarioIds: Array.isArray(tiltak.risikoscenarioIds)
      ? (tiltak.risikoscenarioIds as unknown[]).map((id) => asString(id)).filter(Boolean)
      : risikoscenarioId ? [risikoscenarioId] : [],
    pvkDokumentId: asString(tiltak.pvkDokumentId) ?? '',
    navn: cleanText(tiltak.navn ?? tiltak.name, 'Uten navn'),
    beskrivelse: cleanText(tiltak.beskrivelse),
    frist: cleanText(tiltak.frist),
    iverksatt: typeof tiltak.iverksatt === 'boolean' ? tiltak.iverksatt : undefined,
  };
}

function formatTiltakSection(raw: unknown, index?: number): string {
  const tiltak = normalizeTiltak(raw);
  const title = index !== undefined ? `TILTAK ${index}` : 'TILTAK';
  const lines = [
    formatField('Id', tiltak.id),
    tiltak.risikoscenarioIds.length > 1
      ? formatField('Scenario-IDer', tiltak.risikoscenarioIds.join(', '))
      : formatField('RisikoscenarioId', tiltak.risikoscenarioId),
    formatField('PVK-dokumentId', tiltak.pvkDokumentId),
    formatField('Navn', tiltak.navn),
    formatField('Beskrivelse', tiltak.beskrivelse || '(tom)'),
    formatField('Frist', tiltak.frist),
    formatField('Iverksatt', tiltak.iverksatt),
  ].filter((line): line is string => Boolean(line));

  return boxSection(title, lines.join('\n'));
}

export function registerEtterlevelseTools(server: McpServer, ctx: SessionContext): void {
  const { etterlevelseClient: client } = ctx;

  instrumentedRegisterTool(server, 
    'list_etterlevelse_dokumentasjoner',
    {
      description: 'List etterlevelsedokumentasjoner med enkel filtrering på søk og team.',
      inputSchema: {
        search: z.string().optional().describe('Filtrer på tittel eller etterlevelsenummer'),
        team: z.string().optional().describe('Filtrer på teamnavn'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ search, team }) => {
      try {
        return toolResult(await client.listEtterlevelseDokumentasjoner({ search, team }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_etterlevelse_dokumentasjon',
    {
      description:
        'Hent full etterlevelsedokumentasjon på id, inkludert alle nestede etterlevelser med suksesskriteriebegrunnelser. ' +
        'Bruk get_etterlevelse_status_oversikt i stedet for gap-analyse — den returnerer kun statuser uten begrunnelsestekst.',
      inputSchema: {
        id: z.string().min(1).describe('UUID for etterlevelsedokumentasjonen'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ id }) => {
      try {
        return toolResult(await client.getEtterlevelseDokumentasjon(id));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_etterlevelse_status_oversikt',
    {
      description:
        'Hent statusoversikt for et etterlevelsesdokument — uten begrunnelsestekst. ' +
        'Returnerer kravNummer, kravVersjon, status og suksesskriterieStatus per SK for alle etterlevelser. ' +
        'Bruk dette i stedet for get_etterlevelse_dokumentasjon ved gap-analyse og prioritering. ' +
        'Hent begrunnelsestekst per krav ved behov via get_etterlevelse.',
      inputSchema: {
        id: z.string().min(1).describe('UUID for etterlevelsedokumentasjonen'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ id }) => {
      try {
        return toolResult(await client.getEtterlevelseDokumentasjonStatus(id));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'list_krav',
    {
      description:
        'List gjeldende krav. Med etterlevelseDokumentasjonId returneres kravene for det dokumentet (anbefalt for gap-analyse av et påbegynt dokument). ' +
        'Uten id returneres alle gjeldende krav. Oppgi da irrelevansFor for å få de samme kravene som et nytt dokument med disse egenskapene ville fått.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .optional()
          .describe('UUID for dokumentasjonen — gir kun gjeldende krav for dette dokumentet'),
        irrelevansFor: z
          .array(z.enum(irrelevansForCodes))
          .optional()
          .describe(
            'Egenskaper som IKKE er relevante for systemet (samme koder som i create_etterlevelse_dokumentasjon). ' +
              'Gir kravlisten et dokument med disse egenskapene ville fått. Kan ikke kombineres med etterlevelseDokumentasjonId.',
          ),
        relevansFor: z.string().optional().describe('Filtrer på relevans-for feltet'),
        tema: z.string().optional().describe('Filtrer på tema'),
        tagger: z
          .array(z.string())
          .optional()
          .describe('Filtrer på tagger, f.eks. ["Personvernkonsekvensvurdering"] for PVK-krav'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ etterlevelseDokumentasjonId, irrelevansFor, relevansFor, tema, tagger }) => {
      if (etterlevelseDokumentasjonId && irrelevansFor) {
        return toolError(
          'Oppgi enten etterlevelseDokumentasjonId eller irrelevansFor, ikke begge. ' +
            'Med dokument-ID bruker backend dokumentets egne egenskaper.',
        );
      }
      try {
        const krav = await client.listKrav({ etterlevelseDokumentasjonId, relevansFor, tema, tagger });
        if (!irrelevansFor) {
          return toolResult(krav);
        }
        return toolResult(
          krav.filter((item) =>
            erRelevantKrav(relevansForKoder(isRecord(item) ? item.relevansFor : undefined), irrelevansFor),
          ),
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_krav',
    {
      description:
        'Hent et krav enten med UUID eller formatet K123.1. ' +
        'Før du presenterer eller foreslår en besvarelse, bruk get_krav_for_gjennomgang for kravkontekst ' +
        '(hensikt m.m.) og begin_sk_review (ett suksesskriterium om gangen) for selve SK-beskrivelsen som ' +
        'skal vises til brukeren.',
      inputSchema: {
        id: z.string().min(1).describe('UUID eller krav-id på format K123.1'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ id }) => {
      try {
        return toolResult(await client.getKrav(id));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_krav_for_gjennomgang',
    {
      description:
        'Forbered interaktiv gjennomgang av ett krav. Returnerer og formaterer kravets hensikt, utdypende beskrivelse, ' +
        'varsel, relevans, rettskilder, dokumentasjon og alle suksesskriteriers id/navn/behovForBegrunnelse ' +
        '(IKKE selve SK-beskrivelsen — den hentes ett SK om gangen via begin_sk_review, som er den ' +
        'obligatoriske porten før en skriving). Hvis dokumentasjonId oppgis, inkluderes også eksisterende ' +
        'besvarelse. Vis summary-feltet til brukeren før du kaller begin_sk_review for første SK.',
      inputSchema: {
        krav: z
          .string()
          .regex(/^K\d+\.\d+$/i)
          .describe('Kravreferanse på format K123.1'),
        etterlevelseDokumentasjonId: z
          .string()
          .min(1)
          .optional()
          .describe('UUID for etterlevelsesdokumentasjonen, for å inkludere eksisterende besvarelse'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ krav, etterlevelseDokumentasjonId }) => {
      try {
        const kravRaw = await client.getKrav(krav);
        const kravRecord = isRecord(kravRaw) ? kravRaw : {};
        const kravNummer = asNumber(kravRecord.kravNummer ?? kravRecord.nummer);
        const kravVersjon = asNumber(kravRecord.kravVersjon ?? kravRecord.versjon);
        const successCriteria = Array.isArray(kravRecord.suksesskriterier)
          ? (kravRecord.suksesskriterier as Record<string, unknown>[])
          : [];
        const existingRaw = etterlevelseDokumentasjonId && kravNummer !== undefined && kravVersjon !== undefined
          ? await client.getEtterlevelse({
              etterlevelseDokumentasjonId,
              kravNummer,
              kravVersjon,
            })
          : undefined;
        if (etterlevelseDokumentasjonId && kravNummer !== undefined && kravVersjon !== undefined) {
          recordKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon, existingRaw);
        }

        const title = asString(kravRecord.navn) ?? krav;
        const contextLines = [
          `KRAVKONTEKST FOR GJENNOMGANG: ${title}`,
          `Identifikator: ${kravNummer !== undefined && kravVersjon !== undefined ? `K${kravNummer}.${kravVersjon}` : krav}`,
          `Status: ${asString(kravRecord.status) ?? 'ukjent'}`,
        ];
        const contextFields: Array<[string, unknown]> = [
          ['KRAVETS HENSIKT', kravRecord.hensikt],
          ['UTDYPPENDE BESKRIVELSE', kravRecord.utdypendeBeskrivelse],
          ['VARSELMELDING', kravRecord.varselMelding],
          ['RELEVANS FOR', kravRecord.relevansFor],
          ['DOKUMENTASJON / MER OM KRAVET', kravRecord.dokumentasjon],
          ['BEGREPER', kravRecord.begreper],
          ['REGELVERK', kravRecord.regelverk],
          ['RETTSKILDER', kravRecord.rettskilder],
        ];
        for (const [label, value] of contextFields) {
          if (value !== undefined && value !== null && value !== '') {
            const text = typeof value === 'string' ? stripHtml(value) : JSON.stringify(value, null, 2);
            contextLines.push('', boxSection(label, text));
          }
        }
        // SK-beskrivelser vises IKKE her (verken i summary eller i det rå krav-objektet under) —
        // de hentes ett om gangen via begin_sk_review, som er den obligatoriske porten før en
        // skriving. Å liste alle beskrivelsene her ville invitert til å planlegge/presentere hele
        // bolken samlet, noe hele per-SK-gjennomgangen skal forhindre. id + navn +
        // behovForBegrunnelse beholdes — agenten trenger id-en for å kalle begin_sk_review.
        contextLines.push('', 'SUKSESSKRITERIER (id + navn — beskrivelse hentes via begin_sk_review)');
        const trimmedSuccessCriteria = successCriteria.map((criterion) => {
          const { beskrivelse: _beskrivelse, ...rest } = criterion;
          return rest;
        });
        for (const [index, criterion] of successCriteria.entries()) {
          const criterionId = asString(criterion.id) ?? `#${index + 1}`;
          const criterionName = asString(criterion.navn) ?? `Suksesskriterium ${criterionId}`;
          const needsJustification = criterion.behovForBegrunnelse;
          contextLines.push('', boxSection(
            `SUKSESSKRITERIUM ${index + 1}`,
            [
              `SK${criterionId} — ${criterionName}`,
              needsJustification !== undefined ? `Behov for begrunnelse: ${String(needsJustification)}` : '',
            ].filter(Boolean).join('\n'),
          ));
        }
        if (existingRaw !== undefined) {
          contextLines.push('', boxSection('EKSISTERENDE BESVARELSE', JSON.stringify(existingRaw, null, 2)));
        }
        contextLines.push(
          '',
          'Vis denne kravkonteksten. Kall begin_sk_review for ETT suksesskriterium om gangen for å ' +
            'få full SK-beskrivelse og presentere et forslag — ikke batch-presenter flere SK-er samlet.',
        );

        return toolResult({
          krav: { ...kravRecord, suksesskriterier: trimmedSuccessCriteria },
          eksisterendeBesvarelse: existingRaw,
          summary: contextLines.join('\n'),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_etterlevelse',
    {
      description: 'Hent etterlevelse for en dokumentasjon og et spesifikt krav.',
      inputSchema: {
        etterlevelseDokumentasjonId: z.string().min(1).describe('UUID for dokumentasjonen'),
        kravNummer: z.number().int().describe('Kravnummer'),
        kravVersjon: z.number().int().describe('Kravversjon'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ etterlevelseDokumentasjonId, kravNummer, kravVersjon }) => {
      try {
        const result = await client.getEtterlevelse({
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
        });
        recordKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon, result);
        return toolResult(result);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'lock_document',
    {
      description:
        'Lås sesjonen til en spesifikk etterlevelsesdokumentasjon for skriveoperasjoner. ' +
        'Verifiserer at du er medlem av teamet som eier dokumentet. ' +
        'Lese-tools er alltid frie og påvirkes ikke av låsen. ' +
        'Kall på nytt for å bytte til et annet dokument.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .min(1)
          .describe('UUID for etterlevelsesdokumentasjonen som skal låses'),
      },
      annotations: writeAnnotations,
    },
    async ({ etterlevelseDokumentasjonId }) => {
      try {
        // Bruk REST for å få hasCurrentUserAccess (ikke tilgjengelig i GraphQL)
        const docRaw = await client.getEtterlevelseDokumentasjonRaw(etterlevelseDokumentasjonId);

        if (!isRecord(docRaw)) {
          return toolError(`Fant ikke etterlevelsesdokumentasjon med id ${etterlevelseDokumentasjonId}`);
        }

        const title = typeof docRaw.title === 'string' ? docRaw.title : etterlevelseDokumentasjonId;
        const teams = Array.isArray(docRaw.teams)
          ? docRaw.teams.filter((team): team is string => typeof team === 'string')
          : [];

        if (docRaw.hasCurrentUserAccess === false) {
          return toolError(
            `Du har ikke tilgang til å redigere "${title}". ` +
              `Dokumentet eies av team: ${teams.join(', ')}. ` +
              'Kun teammedlemmer kan låse sesjonen til dette dokumentet.',
          );
        }

        const pvkDokument = await client.getPvkDokument(etterlevelseDokumentasjonId);
        const lockedPvkDokumentId =
          pvkDokument && isRecord(pvkDokument) && typeof pvkDokument.id === 'string'
            ? pvkDokument.id
            : undefined;

        const updated = authStore.updateMcpToken(ctx.mcpAccessToken, {
          lockedDocumentId: etterlevelseDokumentasjonId,
          lockedPvkDokumentId,
          lockedDocumentTitle: title,
        });

        if (!updated) {
          return toolError('Klarte ikke oppdatere sesjonen. Token kan ha utløpt.');
        }

        workSessionTracker.recordLock(userKeyFor(ctx.tokenData), etterlevelseDokumentasjonId);

        return toolResult({
          locked: true,
          documentId: etterlevelseDokumentasjonId,
          documentTitle: title,
          pvkDokumentId: lockedPvkDokumentId ?? null,
          message: `Sesjonen er nå låst til "${title}". Skriveoperasjoner er begrenset til dette dokumentet.`,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_pvk_dokument',
    {
      description:
        'Hent PVK-dokumentet knyttet til et etterlevelsesdokument. Returnerer pvkDokumentId, status og nøkkelfelter. ' +
        'Oppgi etterlevelseDokumentasjonId, eller utelat feltet for å bruke låst dokument fra lock_document.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .uuid()
          .optional()
          .describe('UUID for etterlevelsesdokumentasjonen. Valgfri hvis et dokument er låst med lock_document.'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ etterlevelseDokumentasjonId }) => {
      const documentId = etterlevelseDokumentasjonId ?? ctx.tokenData.lockedDocumentId;
      if (!documentId) {
        return toolError(
          'Oppgi etterlevelseDokumentasjonId, eller lås et dokument med lock_document først.',
        );
      }

      const documentTitle =
        etterlevelseDokumentasjonId && etterlevelseDokumentasjonId !== ctx.tokenData.lockedDocumentId
          ? documentId
          : (ctx.tokenData.lockedDocumentTitle ?? documentId);

      try {
        const pvkDokument = await client.getPvkDokument(documentId);
        if (!pvkDokument || !isRecord(pvkDokument)) {
          return toolResult({
            preview:
              `Ingen PVK-dokument funnet for "${documentTitle}". ` +
              'Kall create_pvk_dokument for å opprette det.',
            found: false,
            etterlevelseDokumentasjonId: documentId,
          });
        }

        const summaryLines = [
          formatField('Etterlevelsesdokument', documentTitle),
          formatField('PVK-dokumentId', pvkDokument.id),
          formatField('Status', pvkDokument.status),
          formatField('PVK-vurdering', pvkDokument.pvkVurdering),
          formatField('PVK-vurdering begrunnelse', pvkDokument.pvkVurderingsBegrunnelse),
          Array.isArray(pvkDokument.ytterligereEgenskaper) && (pvkDokument.ytterligereEgenskaper as unknown[]).length > 0
            ? formatField('Ytterligere egenskaper', (pvkDokument.ytterligereEgenskaper as unknown[]).map((e) => isRecord(e) ? asString(e.code) : asString(e)).filter(Boolean).join(', '))
            : null,
          formatField('Profilering', pvkDokument.dpProcessProfilering),
          formatField('Helautomatisert', pvkDokument.dpProcessHelautomatiskBehandling),
          formatField('Har involvert representant', pvkDokument.harInvolvertRepresentant),
          formatField('Har databehandlerrepresentant', pvkDokument.harDatabehandlerRepresentantInvolvering),
          formatField('BehandlingId', pvkDokument.behandlingId),
          formatField('Sist endret', pvkDokument.sistEndret ?? pvkDokument.sistEndretDato),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('PVK-DOKUMENT', summaryLines.join('\n')),
          found: true,
          etterlevelseDokumentasjonId: documentId,
          pvkDokumentId: asString(pvkDokument.id) ?? null,
          status: asString(pvkDokument.status) ?? null,
          pvkDokument,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'create_pvk_dokument',
    {
      description:
        'Opprett PVK-dokument for det låste etterlevelsesdokumentet. ' +
        'Kall dette i stedet for å be brukeren opprette det manuelt i UI-et. ' +
        'Behovsvurderingen (pvkVurdering) MÅ settes ved opprettelse: et PVK-dokument uten ' +
        'vurdering låses i UI-et og blir utilgjengelig. Etter oppretting oppdateres sesjonen ' +
        'automatisk med pvkDokumentId.',
      inputSchema: {
        pvkVurdering: z
          .enum(['SKAL_UTFORE', 'SKAL_IKKE_UTFORE', 'ALLEREDE_UTFORT', 'LEGGE_OVER_EKSISTERENDE'])
          .describe(
            'Konklusjonen fra behovsvurderingen ("Vurder behovet for PVK"). ' +
              'SKAL_UTFORE: PVK skal gjennomføres digitalt i løsningen. ' +
              'SKAL_IKKE_UTFORE: PVK er ikke nødvendig (oppgi pvkVurderingsBegrunnelse). ' +
              'ALLEREDE_UTFORT: behold en eksisterende, godkjent PVK i Word (oppgi pvkVurderingsBegrunnelse). ' +
              'LEGGE_OVER_EKSISTERENDE: legg over en eksisterende, godkjent Word-PVK as-is i løsningen for ' +
              'digital risikoeier-godkjenning, uten ny PVO-vurdering (oppgi pvkVurderingsBegrunnelse).',
          ),
        pvkVurderingsBegrunnelse: z
          .string()
          .optional()
          .describe(
            'Begrunnelse når pvkVurdering er SKAL_IKKE_UTFORE, ALLEREDE_UTFORT eller LEGGE_OVER_EKSISTERENDE.',
          ),
      },
      annotations: writeAnnotations,
    },
    async ({ pvkVurdering, pvkVurderingsBegrunnelse }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      // Guardrail mot korrupte PVK-data (issue #47): et PVK-dokument uten behovsvurdering fødes
      // som UNDEFINED, og frontend (skalHaPvkDokument i pvkDokumentUtils.ts) låser da hele
      // dokumentet slik at det blir utilgjengelig i UI-et. pvkVurdering er derfor påkrevd (håndhevet
      // av skjemaet), og begrunnelse kreves for alle vurderinger unntatt SKAL_UTFORE — samme regel
      // som frontend-skjemaet (pvkBehovSchema.ts).
      if (
        pvkVurdering !== 'SKAL_UTFORE' &&
        (!pvkVurderingsBegrunnelse || pvkVurderingsBegrunnelse.trim() === '')
      ) {
        return toolError(
          `pvkVurderingsBegrunnelse er påkrevd når pvkVurdering er "${pvkVurdering}". ` +
            'Forklar vurderingen (hvorfor PVK ikke skal gjennomføres, allerede er gjennomført, ' +
            'eller at en eksisterende godkjent Word-PVK legges over as-is).',
        );
      }

      const lockedDocumentId = ctx.tokenData.lockedDocumentId as string;
      const lockedDocumentTitle = ctx.tokenData.lockedDocumentTitle ?? lockedDocumentId;

      try {
        const result = await client.createPvkDokument(lockedDocumentId, {
          pvkVurdering,
          ...(pvkVurderingsBegrunnelse !== undefined ? { pvkVurderingsBegrunnelse } : {}),
        });
        if (!isRecord(result)) {
          return toolError('Uventet svar fra API ved opprettelse av PVK-dokument.');
        }

        const pvkDokumentId = asString(result.id);
        if (!pvkDokumentId) {
          return toolError('PVK-dokument ble opprettet men mangler ID i responsen.');
        }

        authStore.updateMcpToken(ctx.mcpAccessToken, { lockedPvkDokumentId: pvkDokumentId });

        return toolResult({
          message: `✅ PVK-dokument opprettet for "${lockedDocumentTitle}" med vurdering ${pvkVurdering}.`,
          pvkDokumentId,
          pvkVurdering,
          status: asString(result.status) ?? null,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'delete_pvk_dokument',
    {
      description: 'Slett PVK-dokumentet for det låste etterlevelsesdokumentet. Krever aktiv sesjonslås.',
      inputSchema: {
        kommentar: z
          .string()
          .min(1)
          .describe('Kort begrunnelse for slettingen. Lagres i backend sin auditlogg og er påkrevd av etterlevelse-backend.'),
      },
      annotations: destructiveWriteAnnotations,
    },
    async ({ kommentar }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError('Ingen PVK-dokument funnet for dette etterlevelsesdokumentet.');
      }

      try {
        await client.deletePvkDokument(lockedPvkDokumentId, kommentar);
        authStore.updateMcpToken(ctx.mcpAccessToken, { lockedPvkDokumentId: undefined });
        return toolResult({ message: `PVK-dokument ${lockedPvkDokumentId} er slettet.`, pvkDokumentId: lockedPvkDokumentId });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  async function resolvePvkDokumentId(input: {
    pvkDokumentId?: string;
    etterlevelseDokumentasjonId?: string;
  }): Promise<{ ok: true; pvkDokumentId: string } | { ok: false; error: ReturnType<typeof toolError> }> {
    if (input.pvkDokumentId) {
      return { ok: true, pvkDokumentId: input.pvkDokumentId };
    }
    if (input.etterlevelseDokumentasjonId) {
      const pvkDokument = await client.getPvkDokument(input.etterlevelseDokumentasjonId);
      const id = isRecord(pvkDokument) ? asString(pvkDokument.id) : undefined;
      if (!id) {
        return {
          ok: false,
          error: toolError(
            `Ingen PVK-dokument funnet for etterlevelsesdokumentasjon ${input.etterlevelseDokumentasjonId}. ` +
              `Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
          ),
        };
      }
      return { ok: true, pvkDokumentId: id };
    }
    if (ctx.tokenData.lockedPvkDokumentId) {
      return { ok: true, pvkDokumentId: ctx.tokenData.lockedPvkDokumentId };
    }
    if (ctx.tokenData.lockedDocumentId) {
      return {
        ok: false,
        error: toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        ),
      };
    }
    return {
      ok: false,
      error: toolError(
        'Oppgi pvkDokumentId (eller etterlevelseDokumentasjonId), eller lås et dokument med lock_document først.',
      ),
    };
  }

  instrumentedRegisterTool(server, 
    'get_behandlingens_livsloep',
    {
      description:
        'Hent behandlingens livsløp-dokument for et etterlevelsesdokument. ' +
        'Oppgi etterlevelseDokumentasjonId, eller utelat feltet for å bruke låst dokument fra lock_document.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .uuid()
          .optional()
          .describe('UUID for etterlevelsesdokumentasjonen. Valgfri hvis et dokument er låst med lock_document.'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ etterlevelseDokumentasjonId }) => {
      const documentId = etterlevelseDokumentasjonId ?? ctx.tokenData.lockedDocumentId;
      if (!documentId) {
        return toolError(
          'Oppgi etterlevelseDokumentasjonId, eller lås et dokument med lock_document først.',
        );
      }

      const documentTitle =
        etterlevelseDokumentasjonId && etterlevelseDokumentasjonId !== ctx.tokenData.lockedDocumentId
          ? documentId
          : (ctx.tokenData.lockedDocumentTitle ?? documentId);

      try {
        const behandlingensLivsloep = await client.getBehandlingensLivsloep(documentId);
        if (!behandlingensLivsloep || !isRecord(behandlingensLivsloep)) {
          return toolResult({
            preview: `Ingen behandlingens livsløp funnet for "${documentTitle}".`,
            found: false,
            etterlevelseDokumentasjonId: documentId,
          });
        }

        const beskrivelse = cleanText(behandlingensLivsloep.beskrivelse, '(tom)');
        const filer = extractArray(
          behandlingensLivsloep.filer ??
            behandlingensLivsloep.files ??
            behandlingensLivsloep.vedlegg,
        );
        const summaryLines = [
          formatField('Etterlevelsesdokument', documentTitle),
          formatField('Status', behandlingensLivsloep.status),
          `Beskrivelse: ${truncateText(beskrivelse || '(tom)', 200)}`,
          `Antall filer: ${filer.length}`,
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('BEHANDLINGENS LIVSLØP', summaryLines.join('\n')),
          found: true,
          etterlevelseDokumentasjonId: documentId,
          status: asString(behandlingensLivsloep.status) ?? null,
          fileCount: filer.length,
          behandlingensLivsloep,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'list_risikoscenarioer',
    {
      description:
        'List alle risikoscenarioer for et PVK-dokument. ' +
        'Oppgi pvkDokumentId (eller etterlevelseDokumentasjonId), eller utelat feltene for å bruke låst dokument fra lock_document.',
      inputSchema: {
        pvkDokumentId: z
          .string()
          .uuid()
          .optional()
          .describe('UUID for PVK-dokumentet (hentes med get_pvk_dokument). Valgfri hvis et dokument er låst med lock_document.'),
        etterlevelseDokumentasjonId: z
          .string()
          .uuid()
          .optional()
          .describe('Alternativt UUID for etterlevelsesdokumentasjonen — slår opp tilhørende PVK-dokument automatisk.'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ pvkDokumentId, etterlevelseDokumentasjonId }) => {
      try {
        const resolved = await resolvePvkDokumentId({ pvkDokumentId, etterlevelseDokumentasjonId });
        if (!resolved.ok) {
          return resolved.error;
        }

        const targetPvkDokumentId = resolved.pvkDokumentId;
        const scenariosRaw = await client.getRisikoscenarioer(targetPvkDokumentId);
        const scenarios = scenariosRaw.map((scenario) => normalizeRisikoscenario(scenario));
        const preview =
          scenarios.length > 0
            ? [
                `PVK-dokumentId: ${targetPvkDokumentId}`,
                `Antall risikoscenarioer: ${scenarios.length}`,
                '',
                ...scenarios.map((scenario, index) => formatRisikoscenarioSection(scenario, index + 1)),
              ].join('\n\n')
            : `PVK-dokument ${targetPvkDokumentId} har ingen risikoscenarioer enda.`;

        return toolResult({
          preview,
          pvkDokumentId: targetPvkDokumentId,
          count: scenarios.length,
          scenarios,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'list_tiltak',
    {
      description:
        'List alle tiltak for et PVK-dokument. ' +
        'Oppgi pvkDokumentId (eller etterlevelseDokumentasjonId), eller utelat feltene for å bruke låst dokument fra lock_document.',
      inputSchema: {
        pvkDokumentId: z
          .string()
          .uuid()
          .optional()
          .describe('UUID for PVK-dokumentet (hentes med get_pvk_dokument). Valgfri hvis et dokument er låst med lock_document.'),
        etterlevelseDokumentasjonId: z
          .string()
          .uuid()
          .optional()
          .describe('Alternativt UUID for etterlevelsesdokumentasjonen — slår opp tilhørende PVK-dokument automatisk.'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ pvkDokumentId, etterlevelseDokumentasjonId }) => {
      try {
        const resolved = await resolvePvkDokumentId({ pvkDokumentId, etterlevelseDokumentasjonId });
        if (!resolved.ok) {
          return resolved.error;
        }

        const targetPvkDokumentId = resolved.pvkDokumentId;
        const tiltakRaw = await client.getTiltakForPvkDokument(targetPvkDokumentId);
        const tiltak = tiltakRaw.map((item) => normalizeTiltak(item));
        const preview =
          tiltak.length > 0
            ? [
                `PVK-dokumentId: ${targetPvkDokumentId}`,
                `Antall tiltak: ${tiltak.length}`,
                '',
                ...tiltak.map((item, index) => formatTiltakSection(item, index + 1)),
              ].join('\n\n')
            : `PVK-dokument ${targetPvkDokumentId} har ingen tiltak enda.`;

        return toolResult({
          preview,
          pvkDokumentId: targetPvkDokumentId,
          count: tiltak.length,
          tiltak,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // --- Write-tools ---

  instrumentedRegisterTool(server, 
    'link_krav_to_risikoscenario',
    {
      description:
        'Koble et krav-nummer til ett eller flere risikoscenarioer i PVK-dokumentet. Gjør at scenariet vises under det relevante kravet i PVK-visningen. ' +
        `Bare krav med en aktiv versjon som er tagget «${PVK_TAGG}» kan kobles. Finn dem med list_krav og tagger: ["${PVK_TAGG}"]. ` +
        'Kobling er valgfri: risikoer som gjelder behandlingen som helhet, lagres som øvrige scenarioer uten krav.',
      inputSchema: {
        kravnummer: z
          .number()
          .int()
          .positive()
          .describe('Kravnummer (kun tall, ikke versjon), f.eks. 113'),
        risikoscenarioIder: z
          .array(z.string().uuid())
          .min(1)
          .describe('UUIDs for scenariene som skal knyttes til kravet'),
      },
      annotations: writeAnnotations,
    },
    async ({ kravnummer, risikoscenarioIder }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      if (!ctx.tokenData.lockedPvkDokumentId) {
        return toolError(`Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`);
      }

      try {
        const versjoner = await client.getKravVersjoner(kravnummer);
        if (versjoner.length === 0) {
          return toolError(`Fant ikke krav K${kravnummer}.`);
        }
        if (!erPvkKrav(versjoner)) {
          return toolError(
            `Krav K${kravnummer} kan ikke kobles til risikoscenarioer. ` +
              `Bare krav med en aktiv versjon som er tagget «${PVK_TAGG}» kan kobles. ` +
              `Finn gyldige krav med list_krav og tagger: ["${PVK_TAGG}"].`,
          );
        }
      } catch (error) {
        return toolError(error);
      }

      try {
        const result = await client.linkKravToRisikoscenarioer(kravnummer, risikoscenarioIder);
        return toolResult({
          success: true,
          summary: `Krav K${kravnummer} koblet til ${risikoscenarioIder.length} risikoscenario(er)`,
          pvkDokumentId: ctx.tokenData.lockedPvkDokumentId,
          kravnummer,
          risikoscenarioIder,
          result,
        });
      } catch (error) {
        // Backend sjekker alle koblingene på scenarioet når det lagres, ikke bare den nye.
        // Et scenario med eldre koblinger til krav uten PVK-tagg avvises derfor med 400.
        if (error instanceof EtterlevelseApiError && error.status === 400) {
          return toolError(
            `Backend avviste koblingen av K${kravnummer}. Kravet har PVK-tagg, så sannsynlig årsak er at ` +
              'ett av scenarioene har eldre koblinger til krav uten PVK-tagg. ' +
              'Sjekk koblingene med list_risikoscenarioer og fjern de ugyldige med unlink_krav_from_risikoscenario. ' +
              `Detaljer: ${error.message}`,
          );
        }
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'unlink_krav_from_risikoscenario',
    {
      description: 'Fjern koblingen mellom et kravnummer og et risikoscenario i PVK-dokumentet. Krever aktiv sesjonslås.',
      inputSchema: {
        scenarioId: z.string().uuid().describe('UUID for risikoscenarioet'),
        kravnummer: z.number().int().positive().describe('Kravnummer (kun tall, ikke versjon), f.eks. 113'),
      },
      annotations: writeAnnotations,
    },
    async ({ scenarioId, kravnummer }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      try {
        await client.removeKravFromRisikoscenario(scenarioId, kravnummer);
        return toolResult({
          message: `Krav K${kravnummer} er fjernet fra risikoscenario ${scenarioId}.`,
          scenarioId,
          kravnummer,
        });
      } catch (error) {
        // Backend sjekker koblingene som er igjen etter frakobling. Har scenarioet flere
        // koblinger til krav uten PVK-tagg, avvises frakoblingen av hver enkelt.
        if (error instanceof EtterlevelseApiError && error.status === 400) {
          return toolError(
            `Backend avviste frakoblingen av K${kravnummer}. Enten er kravet ikke koblet til scenarioet, ` +
              'eller scenarioet har andre koblinger til krav uten PVK-tagg. ' +
              'I det siste tilfellet fjerner write_risikoscenario med generelScenario: true alle koblingene. ' +
              'Gyldige krav må da kobles på nytt med link_krav_to_risikoscenario. ' +
              `Detaljer: ${error.message}`,
          );
        }
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server,
    'begin_sk_review',
    {
      description:
        'Start den obligatoriske per-SK-gjennomgangen for ETT bestemt suksesskriterium — kall dette ' +
        'FØR du presenterer et forslag for brukeren, ett SK om gangen. Returnerer en ferdig formatert ' +
        '"presentasjon" (kravets hensikt, SK-beskrivelse, eksisterende besvarelse) og et engangs ' +
        '"reviewToken" som write_suksesskriterium krever for akkurat dette suksesskriteriet. ' +
        'Krever aktiv sesjonslås (kall lock_document først). Krever feature-toggle for skriving ' +
        '(nav-etterlevelse-mcp.write-enabled) siden tokenet kun er nyttig for en påfølgende skriving.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .min(1)
          .describe('UUID for dokumentasjonen — må matche låst dokument'),
        kravNummer: z.number().int().describe('Kravnummer'),
        kravVersjon: z.number().int().describe('Kravversjon'),
        suksesskriterieId: z.number().int().describe('ID for suksesskriteriet som skal presenteres'),
      },
      // Ikke readOnlyAnnotations: verktøyet krever requireWriteEnabled() og reserverer et
      // engangs skrivetoken i sesjonstilstanden. Det kaller ingen skrive-endepunkt mot
      // backend (destructiveHint: false), men det er del av skriveflyten, ikke lese-flyten.
      annotations: writeAnnotations,
    },
    async ({ etterlevelseDokumentasjonId, kravNummer, kravVersjon, suksesskriterieId }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx, etterlevelseDokumentasjonId);
      if (guardError) return guardError;

      try {
        const [kravRaw, existingRaw] = await Promise.all([
          client.getKrav(`K${kravNummer}.${kravVersjon}`),
          client.getEtterlevelse({ etterlevelseDokumentasjonId, kravNummer, kravVersjon }),
        ]);

        const krav = isRecord(kravRaw) ? kravRaw : {};
        if (krav.status === 'UTGAATT') {
          return toolError(
            `K${kravNummer}.${kravVersjon} har status UTGAATT. ` +
              'Finn den aktive versjonen via list_krav og bruk den i stedet.',
          );
        }

        recordKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon, existingRaw);

        const suksesskriterier = Array.isArray(krav.suksesskriterier)
          ? (krav.suksesskriterier as Record<string, unknown>[])
          : [];
        const def = suksesskriterier.find(
          (sk) => sk.id === suksesskriterieId || sk.id === String(suksesskriterieId),
        );
        if (!def) {
          return toolError(
            `Fant ikke suksesskriterium ${suksesskriterieId} på K${kravNummer}.${kravVersjon}. ` +
              'Sjekk suksesskriterieId mot get_krav_for_gjennomgang.',
          );
        }

        const kravNavn = typeof krav.navn === 'string' ? krav.navn : `K${kravNummer}.${kravVersjon}`;
        const hensikt = typeof krav.hensikt === 'string' ? stripHtml(krav.hensikt) : '';
        const criterionName =
          typeof def.navn === 'string' ? stripHtml(def.navn) : `Suksesskriterium ${suksesskriterieId}`;
        const criterionDescription =
          typeof def.beskrivelse === 'string' ? stripHtml(def.beskrivelse) : '(Ingen beskrivelse registrert)';
        const behovForBegrunnelse = def.behovForBegrunnelse === true;

        // getEtterlevelse returnerer ett objekt (ikke en liste) — bruk isRecord, ikke extractArray
        const existingRecord = isRecord(existingRaw) ? existingRaw : null;
        const existingSKBs = existingRecord && Array.isArray(existingRecord.suksesskriterieBegrunnelser)
          ? (existingRecord.suksesskriterieBegrunnelser as Record<string, unknown>[])
          : [];
        const existingSKB = existingSKBs.find((e) => Number(e.suksesskriterieId) === suksesskriterieId);
        const existingStatus =
          existingSKB && typeof existingSKB.suksesskriterieStatus === 'string'
            ? existingSKB.suksesskriterieStatus
            : undefined;
        const existingBegrunnelse =
          existingSKB && typeof existingSKB.begrunnelse === 'string' && existingSKB.begrunnelse
            ? existingSKB.begrunnelse
            : undefined;

        const W = 76;
        const lines: string[] = [];
        lines.push(`K${kravNummer}.${kravVersjon} – ${kravNavn}`);
        if (hensikt) {
          lines.push('');
          lines.push(boxSection('KRAVETS HENSIKT', hensikt, W));
        }
        lines.push('');
        lines.push(
          boxSection(`SK${suksesskriterieId} – ${criterionName}`, `KRITERIET SPØR\n${criterionDescription}`, W),
        );
        lines.push('');
        lines.push(
          boxSection(
            'EKSISTERENDE BESVARELSE',
            existingSKB
              ? `Status: ${existingStatus ?? 'ukjent'}\n${existingBegrunnelse ?? '(ingen begrunnelsestekst)'}`
              : 'Ingen eksisterende besvarelse',
            W,
          ),
        );
        lines.push('');
        lines.push(`Behov for begrunnelse: ${behovForBegrunnelse}`);

        const previousToken = ctx.tokenData.activeSkReviewToken;
        const reviewToken = issueSkReviewToken(
          ctx,
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          suksesskriterieId,
        );
        skReviewBeginTotal.inc();
        countReplacedSkReviewToken(
          previousToken,
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          suksesskriterieId,
        );
        countSkGjennomgang(kravNummer, suksesskriterieId, 'presentert');
        workSessionTracker.recordActivity(userKeyFor(ctx.tokenData), etterlevelseDokumentasjonId);

        return toolResult({
          presentasjon: lines.join('\n'),
          reviewToken,
          instruksjon:
            'Vis "presentasjon" ordrett til brukeren, avslutt meldingen med nøyaktig ' +
            '"[G]odkjenn  [H]opp over  [R]ediger", og STOPP. Ikke kall write_suksesskriterium før ' +
            'brukeren har svart. Ved G: kall write_suksesskriterium med dette reviewToken og ' +
            'brukerGodkjenning="G" (eller "R" hvis brukeren redigerte forslaget før godkjenning). ' +
            'Ved H: ikke skriv noe — gå videre til neste SK uten å bruke tokenet. Ved R: la brukeren ' +
            'redigere forslaget, vis det på nytt, og skriv først når brukeren svarer G.',
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          suksesskriterieId,
          suksesskriterieNavn: criterionName,
          behovForBegrunnelse,
          eksisterendeStatus: existingStatus ?? null,
          eksisterendeBegrunnelse: existingBegrunnelse ?? null,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server,
    'write_suksesskriterium',
    {
      description:
        'Skriv/oppdater begrunnelsen for ETT suksesskriterium om gangen. Krever aktiv sesjonslås ' +
        '(kall lock_document først) OG et gyldig reviewToken fra begin_sk_review for akkurat dette ' +
        'suksesskriteriet — kall begin_sk_review, vis "presentasjon" til brukeren og vent på svar ' +
        'FØR dette verktøyet kalles. Henter kravets hensikt og eksisterende begrunnelse og returnerer ' +
        'dem i svaret for menneskelig gjennomgang. ' +
        'Bruk write_krav_status for å sette hele kravets status (f.eks. IKKE_RELEVANT) uten å røre ' +
        'suksesskriterie-begrunnelsene. ' +
        `OPPFYLT kan ikke settes via agenten — sett dette manuelt i ${etterlevelseFrontendUrl} ` +
        'etter at du har lest suksesskriterieteksten og kravets hensikt.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .min(1)
          .describe('UUID for dokumentasjonen — må matche låst dokument'),
        kravNummer: z.number().int().describe('Kravnummer'),
        kravVersjon: z.number().int().describe('Kravversjon'),
        suksesskriterieId: z.number().int().describe('ID for suksesskriteriet som skal oppdateres'),
        begrunnelse: z.string().describe('Begrunnelse for suksesskriteriet'),
        suksesskriterieStatus: z
          .enum(['UNDER_ARBEID', 'IKKE_RELEVANT', 'IKKE_OPPFYLT'])
          .describe('OPPFYLT settes manuelt i UI etter at suksesskriterieteksten er lest og vurdert.'),
        reviewToken: z
          .string()
          .min(1)
          .describe(
            'Engangstoken fra begin_sk_review for akkurat dette suksesskriteriet. Mangler du et ' +
              'gyldig token, kall begin_sk_review først.',
          ),
        brukerGodkjenning: z
          .enum(['G', 'R'])
          .describe(
            '"G" hvis brukeren godkjente forslaget uendret, "R" hvis brukeren redigerte forslaget før ' +
              'godkjenning. Skal alltid gjenspeile et faktisk mottatt svar fra brukeren — ikke fyll inn ' +
              'uten å ha spurt.',
          ),
      },
      annotations: writeAnnotations,
    },
    async ({
      etterlevelseDokumentasjonId,
      kravNummer,
      kravVersjon,
      suksesskriterieId,
      begrunnelse,
      suksesskriterieStatus,
      reviewToken,
      brukerGodkjenning,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx, etterlevelseDokumentasjonId);
      if (guardError) return guardError;

      const tokenCheck = reserveSkReviewToken(
        ctx,
        reviewToken,
        etterlevelseDokumentasjonId,
        kravNummer,
        kravVersjon,
        suksesskriterieId,
      );
      if (!tokenCheck.ok) {
        skReviewWriteOutcomeTotal.inc({ outcome: tokenCheck.outcome, bruker_godkjenning: brukerGodkjenning });
        return tokenCheck.error;
      }

      // Tokenet er nå reservert (fjernet fra sesjonen). Gjenopprett det ved enhver retur eller
      // feil under — kun en faktisk vellykket skriving skal konsumere det permanent.
      let writeSucceeded = false;
      try {
        const [kravRaw, existingRaw] = await Promise.all([
          client.getKrav(`K${kravNummer}.${kravVersjon}`),
          client.getEtterlevelse({ etterlevelseDokumentasjonId, kravNummer, kravVersjon }),
        ]);

        const krav = isRecord(kravRaw) ? kravRaw : {};

        // Advar om UTGAATT-krav
        if (krav.status === 'UTGAATT') {
          return toolError(
            `K${kravNummer}.${kravVersjon} har status UTGAATT. ` +
              'Finn den aktive versjonen via list_krav og bruk den i stedet.',
          );
        }

        // Respekter behovForBegrunnelse: fjern begrunnelsestekst hvis feltet ikke vises i UI
        const suksesskriterier = Array.isArray(krav.suksesskriterier)
          ? (krav.suksesskriterier as Record<string, unknown>[])
          : [];
        const def = suksesskriterier.find(
          (sk) => sk.id === suksesskriterieId || sk.id === String(suksesskriterieId),
        );
        const saniertBegrunnelse = def && def.behovForBegrunnelse === false ? '' : begrunnelse;

        // expectedVersion hentes fra sesjonens sist kjente version for dette kravet
        // (satt av en tidligere lesing eller skriving i DENNE sesjonen) — ikke oppgitt av
        // agenten. Dette unngår at en tidlig lesing (f.eks. get_krav_for_gjennomgang) blir
        // brukt som stale baseline etter at vi selv har skrevet kravet en gang.
        const expectedVersion = getKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon);
        const writeResult = await client.writeSuksesskriterium({
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          suksesskriterieId,
          begrunnelse: saniertBegrunnelse,
          suksesskriterieStatus,
          expectedVersion,
        });
        writeSucceeded = true;
        recordKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon, writeResult);

        // getEtterlevelse returnerer ett objekt (ikke en liste) — bruk isRecord, ikke extractArray
        const existingRecord = isRecord(existingRaw) ? existingRaw : null;
        const existingSKBs = existingRecord && Array.isArray(existingRecord.suksesskriterieBegrunnelser)
          ? (existingRecord.suksesskriterieBegrunnelser as Record<string, unknown>[])
          : [];

        const writeType = determineWriteType(existingSKBs, suksesskriterieId);
        etterlevelseWritesTotal.inc({
          kravnummer: String(kravNummer),
          kravversjon: String(kravVersjon),
          suksesskriterium_id: String(suksesskriterieId),
          suksesskriterium_status: String(suksesskriterieStatus),
          write_type: writeType,
        });
        skReviewWriteOutcomeTotal.inc({ outcome: 'accepted', bruker_godkjenning: brukerGodkjenning });
        const omskrevetIOkt = workSessionTracker.recordSuksesskriteriumWrite(
          userKeyFor(ctx.tokenData),
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          suksesskriterieId,
        );
        countSkGjennomgang(kravNummer, suksesskriterieId, brukerGodkjenning === 'R' ? 'skrevet_r' : 'skrevet_g');
        if (omskrevetIOkt) {
          countSkGjennomgang(kravNummer, suksesskriterieId, 'omskrevet_i_okt');
        }

        // Build summary with krav context for human review
        const kravNavn = typeof krav.navn === 'string' ? krav.navn : `K${kravNummer}.${kravVersjon}`;
        const hensikt = typeof krav.hensikt === 'string' ? stripHtml(krav.hensikt) : '';
        const beskrivelse = typeof krav.beskrivelse === 'string' ? stripHtml(krav.beskrivelse) : '';

        const oldSKB = existingSKBs.find((e) => Number(e.suksesskriterieId) === suksesskriterieId);
        const oldBegrunnelse =
          oldSKB && typeof oldSKB.begrunnelse === 'string' && oldSKB.begrunnelse ? oldSKB.begrunnelse : '(tom)';
        const tekst =
          def && typeof def.navn === 'string' ? stripHtml(def.navn) : `Suksesskriterium ${suksesskriterieId}`;

        const W = 76;
        const lines: string[] = [];
        lines.push(`✅  K${kravNummer}.${kravVersjon} — ${kravNavn}: suksesskriterium oppdatert`);

        if (hensikt) {
          lines.push('');
          lines.push(boxSection('KRAVETS HENSIKT', hensikt, W));
        }

        lines.push('');
        lines.push(boxSection('SUKSESSKRITERIUM', tekst, W));
        lines.push(`  Var    : ${wordWrap(oldBegrunnelse, W - 11, ' '.repeat(11)).trimStart()}`);
        lines.push(`  Skrevet: ${wordWrap(saniertBegrunnelse, W - 11, ' '.repeat(11)).trimStart()}`);
        lines.push(`  Status : ${suksesskriterieStatus}`);

        if (beskrivelse) {
          lines.push('');
          lines.push(boxSection('MER OM KRAVET', beskrivelse, W));
        }

        lines.push('');
        lines.push('⚠  OPPFYLT kan ikke settes via agenten.');
        lines.push(`   Sett OPPFYLT/FERDIG i ${etterlevelseFrontendUrl} etter at du har`);
        lines.push('   lest suksesskriterieteksten og kravets hensikt ovenfor.');

        return toolResult({
          success: true,
          summary: lines.join('\n'),
          result: writeResult,
        });
      } catch (error) {
        return toolError(error);
      } finally {
        if (!writeSucceeded) {
          tokenCheck.release();
        }
      }
    },
  );

  instrumentedRegisterTool(server,
    'write_krav_status',
    {
      description:
        'Sett status for et helt krav (f.eks. IKKE_RELEVANT) uten å røre suksesskriterie-begrunnelsene. ' +
        'Krever aktiv sesjonslås (kall lock_document først). Bruk write_suksesskriterium for å skrive ' +
        'begrunnelser per suksesskriterium. ' +
        `OPPFYLT og FERDIG/FERDIGSTILT kan ikke settes via agenten — sett disse manuelt i ${etterlevelseFrontendUrl} ` +
        'etter at du har lest suksesskriterieteksten og kravets hensikt.',
      inputSchema: {
        etterlevelseDokumentasjonId: z
          .string()
          .min(1)
          .describe('UUID for dokumentasjonen — må matche låst dokument'),
        kravNummer: z.number().int().describe('Kravnummer'),
        kravVersjon: z.number().int().describe('Kravversjon'),
        status: z
          .enum(['UNDER_ARBEID', 'IKKE_RELEVANT'])
          .describe('Status. FERDIG/FERDIGSTILT settes manuelt i UI etter gjennomgang.'),
        statusBegrunnelse: z.string().optional().describe('Begrunnelse for status'),
      },
      annotations: writeAnnotations,
    },
    async ({ etterlevelseDokumentasjonId, kravNummer, kravVersjon, status, statusBegrunnelse }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx, etterlevelseDokumentasjonId);
      if (guardError) return guardError;

      try {
        const kravRaw = await client.getKrav(`K${kravNummer}.${kravVersjon}`);
        const krav = isRecord(kravRaw) ? kravRaw : {};

        // Advar om UTGAATT-krav
        if (krav.status === 'UTGAATT') {
          return toolError(
            `K${kravNummer}.${kravVersjon} har status UTGAATT. ` +
              'Finn den aktive versjonen via list_krav og bruk den i stedet.',
          );
        }

        // expectedVersion hentes fra sesjonens sist kjente version for dette kravet (se
        // write_suksesskriterium over for begrunnelse).
        const expectedVersion = getKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon);
        const writeResult = await client.writeKravStatus({
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
          status,
          statusBegrunnelse,
          expectedVersion,
        });
        recordKnownEtterlevelseVersion(ctx, etterlevelseDokumentasjonId, kravNummer, kravVersjon, writeResult);
        workSessionTracker.recordKravStatusWrite(
          userKeyFor(ctx.tokenData),
          etterlevelseDokumentasjonId,
          kravNummer,
          kravVersjon,
        );

        const kravNavn = typeof krav.navn === 'string' ? krav.navn : `K${kravNummer}.${kravVersjon}`;
        const hensikt = typeof krav.hensikt === 'string' ? stripHtml(krav.hensikt) : '';

        const W = 76;
        const lines: string[] = [];
        lines.push(`✅  K${kravNummer}.${kravVersjon} — ${kravNavn}: status oppdatert`);
        lines.push(`    Status: ${status}`);
        if (statusBegrunnelse) lines.push(`    Statusbegrunnelse: ${statusBegrunnelse}`);

        if (hensikt) {
          lines.push('');
          lines.push(boxSection('KRAVETS HENSIKT', hensikt, W));
        }

        return toolResult({
          success: true,
          summary: lines.join('\n'),
          result: writeResult,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'delete_krav_besvarelse',
    {
      description:
        'Slett etterlevelsesbesvarelsen for ETT krav (én etterlevelse-rad med dens ' +
        'suksesskriteriebegrunnelser) på det låste dokumentet. Sletter ikke hele ' +
        'etterlevelsesdokumentasjonen. Krever aktiv sesjonslås.',
      inputSchema: {
        etterlevelseId: z.string().uuid().describe('UUID for etterlevelsen (kravbesvarelsen) som skal slettes'),
        kommentar: z
          .string()
          .min(1)
          .describe('Kort begrunnelse for slettingen. Lagres i backend sin auditlogg og er påkrevd av etterlevelse-backend.'),
      },
      annotations: destructiveWriteAnnotations,
    },
    async ({ etterlevelseId, kommentar }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      try {
        await client.deleteEtterlevelse(etterlevelseId, kommentar);
        return toolResult({ message: `Etterlevelse ${etterlevelseId} er slettet.`, etterlevelseId });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_etterlevelse_dokumentasjon',
    {
      description:
        'Oppdater agentrelevante felter på det låste etterlevelsesdokumentet med sikker partial update: GET, fjern read-only felt, merge oppgitte felter og send full PUT.',
      inputSchema: {
        beskrivelse: z
          .string()
          .optional()
          .describe(
            'Beskrivelse av etterlevelsesdokumentasjonen — kontekst, løsning og målgruppe. ' +
              'Hvis system-context.md finnes i repoet, bruk systembeskrivelsen derfra som utgangspunkt.',
          ),
        behandlingIds: z
          .array(z.string())
          .optional()
          .describe(
            'UUID-liste over behandlinger fra behandlingskatalogen som knyttes til dokumentet. ' +
              'Bruk search_behandlinger for å finne riktig UUID fra B-nummer eller navn.',
          ),
        dpBehandlingIds: z
          .array(z.string())
          .optional()
          .describe(
            'UUID-liste over behandlinger der Nav opptrer som databehandler (D-nummer), ' +
              'fra «Nav som databehandler» i behandlingskatalogen. Bruk search_dp_behandlinger ' +
              'for å finne riktig UUID fra D-nummer eller navn. Minst ett av behandlingIds eller ' +
              'dpBehandlingIds må være satt.',
          ),
        irrelevansFor: z
          .array(z.enum(irrelevansForCodes))
          .optional()
          .describe(
            'Egenskaper som IKKE er relevante for dette systemet. ' +
              'PERSONOPPLYSNINGER: behandler ikke personopplysninger. ' +
              'INTERN_SKJERMFLATE: ingen intern brukerflate. ' +
              'EKSTERN_SKJERMFLATE: ingen ekstern brukerflate. ' +
              'EGETUTVIKLETSYSTEM: drifter ikke egetutviklet system. ' +
              'VEDTAKSBEHANDLING: systemet fatter ikke vedtak. ' +
              'OKONOMISYSTEM: ingen økonomi/utbetaling.',
          ),
        Risikovurderinger: z
          .array(z.string())
          .optional()
          .describe('Lenker og beskrivelser til risikovurderinger, formatert som markdown'),
        prioritertKravNummer: z
          .array(z.string())
          .optional()
          .describe(
            'Kravnumre (uten versjon) sortert etter prioritet, f.eks. ["253", "191", "230"]',
          ),
        teams: z
          .array(z.string())
          .optional()
          .describe('UUID-liste over team fra teamkatalogen som eier dokumentet'),
        resources: z
          .array(z.string())
          .optional()
          .describe('NAV-identer for enkeltpersoner som eier dokumentet (fallback hvis team mangler)'),
        nomAvdelingId: z
          .string()
          .min(1)
          .optional()
          .describe('NOM-id for avdelingen som er ansvarlig (påkrevd av UI)'),
        avdelingNavn: z
          .string()
          .min(1)
          .optional()
          .describe('Navn på avdelingen (påkrevd av UI)'),
        varslingsadresser: z
          .array(varslingsadresseSchema)
          .min(1)
          .optional()
          .describe('Varslingsadresser (Slack-kanal/-bruker eller e-post) — min 1 kreves av UI'),
        behandlerPersonopplysninger: z
          .boolean()
          .optional()
          .describe('Angir om systemet behandler personopplysninger'),
        title: z
          .string()
          .min(1)
          .optional()
          .describe('Tittel på etterlevelsesdokumentasjonen'),
      },
      annotations: writeAnnotations,
    },
    async ({
      beskrivelse,
      behandlingIds,
      dpBehandlingIds,
      irrelevansFor,
      Risikovurderinger,
      prioritertKravNummer,
      teams,
      resources,
      nomAvdelingId,
      avdelingNavn,
      varslingsadresser,
      behandlerPersonopplysninger,
      title,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const lockedDocumentId = ctx.tokenData.lockedDocumentId as string;

      try {
        const current = await client.getEtterlevelseDokumentasjonRaw(lockedDocumentId);
        const cleaned = sanitizeEtterlevelseDokumentasjonForUpdate(current);

        if (beskrivelse !== undefined) cleaned.beskrivelse = beskrivelse;
        if (behandlingIds !== undefined) cleaned.behandlingIds = behandlingIds;
        if (dpBehandlingIds !== undefined) cleaned.dpBehandlingIds = dpBehandlingIds;
        if (irrelevansFor !== undefined) cleaned.irrelevansFor = irrelevansFor;
        if (Risikovurderinger !== undefined) cleaned.risikovurderinger = Risikovurderinger;
        if (prioritertKravNummer !== undefined) cleaned.prioritertKravNummer = prioritertKravNummer;
        if (teams !== undefined) cleaned.teams = teams;
        if (resources !== undefined) cleaned.resources = resources;
        if (nomAvdelingId !== undefined) cleaned.nomAvdelingId = nomAvdelingId;
        if (avdelingNavn !== undefined) cleaned.avdelingNavn = avdelingNavn;
        if (varslingsadresser !== undefined) cleaned.varslingsadresser = varslingsadresser;
        if (behandlerPersonopplysninger !== undefined) cleaned.behandlerPersonopplysninger = behandlerPersonopplysninger;
        if (title !== undefined) cleaned.title = title;

        const result = await client.updateEtterlevelseDokumentasjon(lockedDocumentId, cleaned);
        const saved = isRecord(result) ? result : {};
        const savedTitle = asString(saved.title) ?? ctx.tokenData.lockedDocumentTitle ?? '';
        const etterlevelseNummer = asString(saved.etterlevelseNummer) ?? '';

        const lines: string[] = [
          `✅ Etterlevelsesdokumentasjon oppdatert: ${savedTitle} (E${etterlevelseNummer})`,
          '',
        ];
        if (beskrivelse !== undefined) {
          lines.push(
            `Beskrivelse: ${beskrivelse.slice(0, 80)}${beskrivelse.length > 80 ? '…' : ''}`,
          );
        }
        if (behandlingIds !== undefined) {
          lines.push(`BehandlingIds: ${behandlingIds.join(', ')}`);
        }
        if (dpBehandlingIds !== undefined) {
          lines.push(`DpBehandlingIds: ${dpBehandlingIds.join(', ')}`);
        }
        if (irrelevansFor !== undefined) {
          lines.push(`IrrelevansFor: ${irrelevansFor.join(', ') || '(ingen)'}`);
        }
        if (Risikovurderinger !== undefined) {
          lines.push(`Risikovurderinger: ${Risikovurderinger.length} lenker`);
        }
        if (prioritertKravNummer !== undefined) {
          lines.push(`Prioritert kravliste: ${prioritertKravNummer.join(', ')}`);
        }
        if (teams !== undefined) {
          lines.push(`Teams: ${teams.join(', ')}`);
        }
        if (resources !== undefined) {
          lines.push(`Resources: ${resources.join(', ')}`);
        }
        if (nomAvdelingId !== undefined) {
          lines.push(`Avdeling: ${avdelingNavn ?? ''} (${nomAvdelingId})`);
        }
        if (varslingsadresser !== undefined) {
          lines.push(`Varslingsadresser: ${varslingsadresser.map((v: Record<string, unknown>) => `${v.type}:${v.adresse}`).join(', ')}`);
        }
        if (title !== undefined) {
          lines.push(`Tittel: ${title}`);
        }

        return toolResult({
          success: true,
          summary: lines.join('\n'),
          etterlevelseDokumentasjonId: lockedDocumentId,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_behandlingens_livsloep',
    {
      description:
        'Opprett eller oppdater behandlingens livsløp for det låste etterlevelsesdokumentet. ' +
        'Bruker multipart/form-data og kan sende vedlegg som base64.',
      inputSchema: {
        beskrivelse: z.string().describe('Beskrivelse av behandlingens livsløp (markdown)'),
        filer: z
          .array(
            z.object({
              navn: z.string().describe('Filnavn, f.eks. livsloep.png'),
              type: z
                .enum(['image/png', 'image/jpeg', 'application/pdf'])
                .describe('MIME-type'),
              innhold: z.string().describe('Base64-kodet filinnhold'),
            }),
          )
          .optional()
          .describe('Opptil 4 filer (PDF, PNG, JPG, maks 5 MB per fil). Erstatter eksisterende filer.'),
      },
      annotations: writeAnnotations,
    },
     async ({ beskrivelse, filer }) => {
       const writeGuardError = requireWriteEnabled();
       if (writeGuardError) return writeGuardError;

       const guardError = requireDocumentLock(ctx);
       if (guardError) {
         return guardError;
       }

       const lockedDocumentId = ctx.tokenData.lockedDocumentId as string;
       const lockedDocumentTitle = ctx.tokenData.lockedDocumentTitle ?? lockedDocumentId;

       try {
         // Sjekk om det finnes eksisterende filer som vil gå tapt ved oppdatering uten vedlegg
         if (!filer || filer.length === 0) {
           const existing = await client.getBehandlingensLivsloep(lockedDocumentId);
           if (isRecord(existing)) {
             const existingFiler = extractArray(
               existing.filer ?? existing.files ?? existing.vedlegg,
             );
             if (existingFiler.length > 0) {
               // fil-feltet i responsen er base64-kodet innhold — re-upload automatisk
               const canReuse = existingFiler.every(
                 (f) => isRecord(f) && typeof f.fil === 'string' && f.fil.length > 0,
               );
               if (canReuse) {
                 const reusedfiler = existingFiler
                   .filter((f): f is Record<string, unknown> => isRecord(f))
                   .map((f) => ({
                     navn: asString(f.filnavn ?? f.navn ?? f.name) ?? 'ukjent',
                     type: (asString(f.filtype ?? f.type) ?? 'application/octet-stream') as
                       | 'image/png'
                       | 'image/jpeg'
                       | 'application/pdf',
                     innhold: asString(f.fil) ?? '',
                   }));
                 filer = reusedfiler;
               } else {
                 const filnavn = existingFiler
                   .map((f) => (isRecord(f) ? asString(f.filnavn ?? f.navn ?? f.name) : null))
                   .filter(Boolean)
                   .map((n) => `  - ${n}`)
                   .join('\n');
                 return toolError(
                   `Livsløpet har ${existingFiler.length} eksisterende fil(er) som ikke kan hentes automatisk.\n` +
                   `Eksisterende filer:\n${filnavn || '  (navn ikke tilgjengelig)'}\n\n` +
                   `Send filene på nytt som base64 i filer-parameteren for å bevare dem.`,
                 );
               }
             }
           }
         }

         const result = await client.upsertBehandlingensLivsloep(lockedDocumentId, beskrivelse, filer);
         const saved = isRecord(result) ? result : {};
         const previewLines = [
           formatField('Etterlevelsesdokument', lockedDocumentTitle),
           formatField('LivsløpId', saved.id),
           formatField('Beskrivelse', saved.beskrivelse ?? beskrivelse),
           formatField('Antall vedlegg sendt', filer?.length ?? 0),
           formatListField(
             'Vedlegg',
             filer?.map((fil: { navn?: string }) => fil.navn),
           ),
         ].filter((line): line is string => Boolean(line));

         return toolResult({
           preview: boxSection('BEHANDLINGENS LIVSLØP', previewLines.join('\n')),
           etterlevelseDokumentasjonId: lockedDocumentId,
           behandlingensLivsloep: saved,
           result,
         });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'delete_behandlingens_livsloep',
    {
      description: 'Slett behandlingens livsløp-dokument for det låste etterlevelsesdokumentet. Krever aktiv sesjonslås.',
      inputSchema: {
        kommentar: z
          .string()
          .min(1)
          .describe('Kort begrunnelse for slettingen. Lagres i backend sin auditlogg og er påkrevd av etterlevelse-backend.'),
      },
      annotations: destructiveWriteAnnotations,
    },
    async ({ kommentar }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      const lockedDocumentId = ctx.tokenData.lockedDocumentId as string;

      try {
        const existing = await client.getBehandlingensLivsloep(lockedDocumentId);
        if (!existing || !isRecord(existing) || typeof existing.id !== 'string') {
          return toolError('Ingen behandlingens livsløp funnet for dette dokumentet.');
        }
        await client.deleteBehandlingensLivsloep(existing.id, kommentar);
        return toolResult({ message: `Behandlingens livsløp ${existing.id} er slettet.`, livsloepId: existing.id });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_behandlingens_art_og_omfang',
    {
      description:
        'Opprett eller oppdater behandlingens art og omfang for det låste etterlevelsesdokumentet.',
      inputSchema: {
        stemmerPersonkategorier: z
          .boolean()
          .optional()
          .describe('Stemmer personkategoriene fra behandlingskatalogen?'),
        personkategoriAntallBeskrivelse: z
          .string()
          .optional()
          .describe('Beskrivelse av personkategorier og antall'),
        tilgangsBeskrivelsePersonopplysningene: z
          .string()
          .optional()
          .describe('Hvem har tilgang til personopplysningene?'),
        lagringsBeskrivelsePersonopplysningene: z
          .string()
          .optional()
          .describe('Hvor lagres og videresendes personopplysningene?'),
      },
      annotations: writeAnnotations,
    },
    async ({
      stemmerPersonkategorier,
      personkategoriAntallBeskrivelse,
      tilgangsBeskrivelsePersonopplysningene,
      lagringsBeskrivelsePersonopplysningene,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const lockedDocumentId = ctx.tokenData.lockedDocumentId as string;
      const lockedDocumentTitle = ctx.tokenData.lockedDocumentTitle ?? lockedDocumentId;
      const request = {
        ...(stemmerPersonkategorier !== undefined ? { stemmerPersonkategorier } : {}),
        ...(personkategoriAntallBeskrivelse !== undefined ? { personkategoriAntallBeskrivelse } : {}),
        ...(tilgangsBeskrivelsePersonopplysningene !== undefined
          ? { tilgangsBeskrivelsePersonopplysningene }
          : {}),
        ...(lagringsBeskrivelsePersonopplysningene !== undefined
          ? { lagringsBeskrivelsePersonopplysningene }
          : {}),
      };

      try {
        const result = await client.upsertBehandlingensArtOgOmfang(lockedDocumentId, request);
        const saved = isRecord(result) ? { ...request, ...result } : request;
        const previewLines = [
          formatField('Etterlevelsesdokument', lockedDocumentTitle),
          formatField('Art og omfangId', isRecord(result) ? result.id : undefined),
          formatField('Stemmer personkategorier', saved.stemmerPersonkategorier),
          formatField(
            'Personkategorier og antall',
            saved.personkategoriAntallBeskrivelse,
          ),
          formatField(
            'Tilgang til personopplysningene',
            saved.tilgangsBeskrivelsePersonopplysningene,
          ),
          formatField(
            'Lagring og videresending',
            saved.lagringsBeskrivelsePersonopplysningene,
          ),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('BEHANDLINGENS ART OG OMFANG', previewLines.join('\n')),
          etterlevelseDokumentasjonId: lockedDocumentId,
          behandlingensArtOgOmfang: saved,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_pvk_involvering',
    {
      description:
        'Oppdater involveringsfelter på det låste PVK-dokumentet ved å hente eksisterende dokument og sende full PUT.',
      inputSchema: {
        harInvolvertRepresentant: z.boolean().optional(),
        representantInvolveringsBeskrivelse: z.string().optional(),
        harDatabehandlerRepresentantInvolvering: z.boolean().optional(),
        dataBehandlerRepresentantInvolveringBeskrivelse: z.string().optional(),
      },
      annotations: writeAnnotations,
    },
    async ({
      harInvolvertRepresentant,
      representantInvolveringsBeskrivelse,
      harDatabehandlerRepresentantInvolvering,
      dataBehandlerRepresentantInvolveringBeskrivelse,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        );
      }

      const patch = {
        ...(harInvolvertRepresentant !== undefined ? { harInvolvertRepresentant } : {}),
        ...(representantInvolveringsBeskrivelse !== undefined
          ? { representantInvolveringsBeskrivelse }
          : {}),
        ...(harDatabehandlerRepresentantInvolvering !== undefined
          ? { harDatabehandlerRepresentantInvolvering }
          : {}),
        ...(dataBehandlerRepresentantInvolveringBeskrivelse !== undefined
          ? { dataBehandlerRepresentantInvolveringBeskrivelse }
          : {}),
      };

      if (Object.keys(patch).length === 0) {
        return toolError('Oppgi minst ett involveringsfelt som skal oppdateres.');
      }

      try {
        const result = await client.patchPvkDokument(lockedPvkDokumentId, patch);
        const saved = isRecord(result) ? result : patch;
        const previewLines = [
          formatField('PVK-dokumentId', lockedPvkDokumentId),
          formatField('Har involvert representant', saved.harInvolvertRepresentant),
          formatField(
            'Beskrivelse av representantinvolvering',
            saved.representantInvolveringsBeskrivelse,
          ),
          formatField(
            'Har databehandlerrepresentant-involvering',
            saved.harDatabehandlerRepresentantInvolvering,
          ),
          formatField(
            'Beskrivelse av databehandlerrepresentant-involvering',
            saved.dataBehandlerRepresentantInvolveringBeskrivelse,
          ),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('PVK INVOLVERING', previewLines.join('\n')),
          pvkDokumentId: lockedPvkDokumentId,
          pvkDokument: saved,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_pvk_risikoeier',
    {
      description:
        'Oppdater merknad til risikoeier på det låste PVK-dokumentet. ' +
        'Brukes når PVK skal sendes til risikoeier for godkjenning etter at PVO har vurdert. ' +
        'Feltet rendres som markdown i UI-et — bruk **fet**, ## overskrifter og - lister. ' +
        'Tonen bør være lederrettet og ikke-teknisk: hva behandlingen er, hovedkonklusjon, ' +
        'hvordan PVOs bemerkninger er håndtert, og hva som gjenstår. ' +
        'Agenten setter ALDRI status til TRENGER_GODKJENNING eller GODKJENT_AV_RISIKOEIER — gjøres manuelt i UI.',
      inputSchema: {
        merknadTilRisikoeier: z
          .string()
          .min(1)
          .describe(
            'Lederrettet oppsummering til risikoeier. Rendres som markdown i UI-et.',
          ),
      },
      annotations: writeAnnotations,
    },
    async ({ merknadTilRisikoeier }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        );
      }

      try {
        const result = await client.patchPvkDokument(lockedPvkDokumentId, {
          merknadTilRisikoeier,
        });
        const saved = isRecord(result) ? result : { merknadTilRisikoeier };
        const previewLines = [
          formatField('PVK-dokumentId', lockedPvkDokumentId),
          formatField('Merknad til risikoeier', saved.merknadTilRisikoeier),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('PVK MERKNAD TIL RISIKOEIER', previewLines.join('\n')),
          pvkDokumentId: lockedPvkDokumentId,
          pvkDokument: saved,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_pvk_melding_til_pvo',
    {
      description:
        'Skriv eller oppdater utkast til melding til personvernombudet (PVO) på det låste PVK-dokumentet. ' +
        'Lagres alltid som utkast — agenten sender aldri inn til PVO. ' +
        `Teamet trykker «Send inn» i ${etterlevelseFrontendUrl} når de er klare. ` +
        'Feltene rendres som markdown i UI-et. ' +
        'merknadTilPvo: bakgrunn og spørsmål til PVO. ' +
        'endringsNotat: oppsummering av endringer siden forrige innsending (kun ved revurdering).',
      inputSchema: {
        merknadTilPvo: z
          .string()
          .min(1)
          .describe('Bakgrunn, begrunnelse og eventuelle spørsmål til PVO. Rendres som markdown.'),
        endringsNotat: z
          .string()
          .optional()
          .describe('Oppsummering av endringer siden siste PVO-tilbakemelding. Kun relevant ved revurdering.'),
      },
      annotations: writeAnnotations,
    },
    async ({ merknadTilPvo, endringsNotat }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          'Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument først.',
        );
      }

      try {
        const existing = await client.getPvkDokumentById(lockedPvkDokumentId);
        if (!isRecord(existing)) {
          return toolError(`Fant ikke PVK-dokument med id ${lockedPvkDokumentId}`);
        }

        const antall = typeof existing.antallInnsendingTilPvo === 'number'
          ? existing.antallInnsendingTilPvo
          : 0;
        const existingMeldinger = Array.isArray(existing.meldingerTilPvo)
          ? existing.meldingerTilPvo
          : [];

        // Finn eventuelt eksisterende utkast (sendtTilPvoDato er tom) og oppdater det,
        // eller legg til ny melding
        const utkastIndex = existingMeldinger.findIndex(
          (m) => isRecord(m) && (!m.sendtTilPvoDato || m.sendtTilPvoDato === ''),
        );

        const nyMelding = {
          innsendingId: antall + 1,
          merknadTilPvo,
          endringsNotat: endringsNotat ?? '',
          sendtTilPvoDato: '',   // utkast — teamet sender manuelt
          sendtTilPvoAv: '',
          etterlevelseDokumentVersjon: existing.currentEtterlevelseDokumentVersjon ?? 1,
        };

        const oppdatertMeldinger = utkastIndex >= 0
          ? existingMeldinger.map((m, i) => (i === utkastIndex ? nyMelding : m))
          : [...existingMeldinger, nyMelding];

        const result = await client.patchPvkDokument(lockedPvkDokumentId, {
          meldingerTilPvo: oppdatertMeldinger,
        });

        const action = utkastIndex >= 0 ? 'oppdatert' : 'opprettet';
        const previewLines = [
          formatField('PVK-dokumentId', lockedPvkDokumentId),
          formatField('Handling', `Utkast ${action} (innsendingId: ${nyMelding.innsendingId})`),
          formatField('Merknad til PVO', merknadTilPvo.slice(0, 120) + (merknadTilPvo.length > 120 ? '…' : '')),
          endringsNotat ? formatField('Endringsnotat', endringsNotat.slice(0, 80) + (endringsNotat.length > 80 ? '…' : '')) : null,
          formatField('Status', `Utkast — send inn manuelt i ${etterlevelseFrontendUrl}`),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('PVK MELDING TIL PVO', previewLines.join('\n')),
          pvkDokumentId: lockedPvkDokumentId,
          innsendingId: nyMelding.innsendingId,
          action,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_ytterligere_egenskaper_koder',
    {
      description:
        'Hent gyldige koder for ytterligereEgenskaper (DPIA-triggere) fra backend-codelisten ' +
        'YTTERLIGERE_EGENSKAPER. Kall denne før write_pvk_egenskaper for å vite hvilke koder som ' +
        'er gyldige — kodene er data i backend og kan ikke antas. Returnerer code, navn og beskrivelse.',
      inputSchema: {},
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const koder = await client.getCodelist('YTTERLIGERE_EGENSKAPER');
        return toolResult({ koder });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_pvk_egenskaper',
    {
      description:
        'Oppdater egenskaper på det låste PVK-dokumentet ved å hente eksisterende dokument og sende full PUT. ' +
        'Dekker veiviseren "Vurder behovet for PVK" i UI-et.',
      inputSchema: {
        dpProcessProfilering: z
          .boolean()
          .optional()
          .describe('Behandlingen innebærer profilering'),
        dpProcessHelautomatiskBehandling: z
          .boolean()
          .optional()
          .describe('Behandlingen er helautomatisert'),
        ytterligereEgenskaper: z
          .array(z.string())
          .optional()
          .describe(ytterligereEgenskaperDescription),
        pvkVurdering: z
          .enum(['SKAL_UTFORE', 'SKAL_IKKE_UTFORE', 'ALLEREDE_UTFORT', 'LEGGE_OVER_EKSISTERENDE'])
          .optional()
          .describe(
            'Konklusjon fra PVK-behovsvurderingen. ' +
              'SKAL_UTFORE: PVK skal gjennomføres digitalt i løsningen. ' +
              'SKAL_IKKE_UTFORE: PVK er ikke nødvendig (oppgi pvkVurderingsBegrunnelse). ' +
              'ALLEREDE_UTFORT: behold eksisterende, godkjent PVK i Word (oppgi pvkVurderingsBegrunnelse). ' +
              'LEGGE_OVER_EKSISTERENDE: legg over en eksisterende, godkjent Word-PVK as-is for digital ' +
              'risikoeier-godkjenning, uten ny PVO-vurdering (oppgi pvkVurderingsBegrunnelse).',
          ),
        pvkVurderingsBegrunnelse: z
          .string()
          .optional()
          .describe(
            'Begrunnelse for pvkVurdering. Påkrevd for alle vurderinger unntatt SKAL_UTFORE ' +
              '(SKAL_IKKE_UTFORE, ALLEREDE_UTFORT, LEGGE_OVER_EKSISTERENDE).',
          ),
      },
      annotations: writeAnnotations,
    },
    async ({
      dpProcessProfilering,
      dpProcessHelautomatiskBehandling,
      ytterligereEgenskaper,
      pvkVurdering,
      pvkVurderingsBegrunnelse,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        );
      }

      // Valider ytterligereEgenskaper dynamisk mot backend-codelisten YTTERLIGERE_EGENSKAPER.
      // Codelists er data (admin-redigerbare), ikke kode, så en hardkodet enum ville drevet fra
      // backend. Henter kun når feltet faktisk settes.
      let validerteEgenskaper: string[] | undefined;
      if (ytterligereEgenskaper !== undefined) {
        let gyldigeKoder: string[];
        try {
          const codelist = await client.getCodelist('YTTERLIGERE_EGENSKAPER');
          gyldigeKoder = codelist.map((entry) => entry.code);
        } catch (error) {
          return toolError(
            'Klarte ikke hente codelisten YTTERLIGERE_EGENSKAPER for validering: ' +
              (error instanceof Error ? error.message : String(error)),
          );
        }
        const gyldigeSet = new Set(gyldigeKoder);
        const normaliserte = ytterligereEgenskaper.map((kode: string) => kode.trim().toUpperCase());
        const ugyldige = normaliserte.filter((kode: string) => !gyldigeSet.has(kode));
        if (ugyldige.length > 0) {
          return toolError(
            `Ugyldige ytterligereEgenskaper-koder: ${ugyldige.join(', ')}. ` +
              `Gyldige koder fra backend-codelisten YTTERLIGERE_EGENSKAPER: ${gyldigeKoder.join(', ') || '(tom)'}.`,
          );
        }
        validerteEgenskaper = normaliserte;
      }

      const patch = {
        ...(dpProcessProfilering !== undefined ? { dpProcessProfilering } : {}),
        ...(dpProcessHelautomatiskBehandling !== undefined
          ? { dpProcessHelautomatiskBehandling }
          : {}),
        ...(validerteEgenskaper !== undefined ? { ytterligereEgenskaper: validerteEgenskaper } : {}),
        ...(pvkVurdering !== undefined ? { pvkVurdering } : {}),
        ...(pvkVurderingsBegrunnelse !== undefined ? { pvkVurderingsBegrunnelse } : {}),
      };

      if (Object.keys(patch).length === 0) {
        return toolError('Oppgi minst ett egenskapsfelt som skal oppdateres.');
      }

      const effectivePvkVurdering = pvkVurdering ?? (patch as Record<string, unknown>).pvkVurdering;
      if (
        effectivePvkVurdering !== undefined &&
        effectivePvkVurdering !== 'SKAL_UTFORE' &&
        (!pvkVurderingsBegrunnelse || pvkVurderingsBegrunnelse.trim() === '')
      ) {
        return toolError(
          `pvkVurderingsBegrunnelse er påkrevd når pvkVurdering er "${effectivePvkVurdering}". ` +
            'Forklar vurderingen (hvorfor PVK ikke skal gjennomføres, allerede er gjennomført, ' +
            'eller at en eksisterende godkjent Word-PVK legges over as-is).',
        );
      }

      try {
        const result = await client.patchPvkDokument(lockedPvkDokumentId, patch);
        const saved = isRecord(result) ? result : patch;
        const previewLines = [
          formatField('PVK-dokumentId', lockedPvkDokumentId),
          formatField('Profilering', saved.dpProcessProfilering),
          formatField('Helautomatisert behandling', saved.dpProcessHelautomatiskBehandling),
          formatListField(
            'Ytterligere egenskaper',
            Array.isArray(saved.ytterligereEgenskaper)
              ? saved.ytterligereEgenskaper.map((value) => asString(value))
              : undefined,
          ),
          formatField('PVK-vurdering', saved.pvkVurdering),
          formatField('Begrunnelse', saved.pvkVurderingsBegrunnelse),
        ].filter((line): line is string => Boolean(line));

        return toolResult({
          preview: boxSection('PVK EGENSKAPER', previewLines.join('\n')),
          pvkDokumentId: lockedPvkDokumentId,
          pvkDokument: saved,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
     'write_risikoscenario',
    {
      description:
        'Opprett eller oppdater et risikoscenario i PVK-dokumentet. Krever aktiv sesjonslås (kall lock_document først).',
      inputSchema: {
        scenarioId: z.string().uuid().optional().describe('UUID for risikoscenarioet ved oppdatering'),
        navn: z.string().min(1).describe('Kort navn på risikoscenarioet (ren tekst — markdown vises som tegn)'),
        beskrivelse: z.string().min(1).describe('Beskrivelse av risikoscenarioet (ren tekst — markdown vises som tegn)'),
        generelScenario: z
          .boolean()
          .optional()
          .describe(
            'true = øvrig risikoscenario uten kravkobling, false = krav-koblet. ' +
              'Ved OPPRETTING er standard false (krav-koblet) hvis feltet utelates. ' +
              'Ved OPPDATERING bevares eksisterende verdi hvis feltet utelates — oppgi det ' +
              'eksplisitt for å endre type.',
          ),
        sannsynlighetsNivaa: z.number().int().min(1).max(5).optional(),
        sannsynlighetsNivaaBegrunnelse: z
          .string()
          .optional()
          .describe('Begrunnelse for sannsynlighetsvurderingen. Påkrevd når sannsynlighetsNivaa er satt.'),
        konsekvensNivaa: z.number().int().min(1).max(5).optional(),
        konsekvensNivaaBegrunnelse: z
          .string()
          .optional()
          .describe('Begrunnelse for konsekvensvurderingen. Påkrevd når konsekvensNivaa er satt.'),
        sannsynlighetsNivaaEtterTiltak: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('Sannsynlighetsnivå etter tiltak (1-5)'),
        konsekvensNivaaEtterTiltak: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('Konsekvensnivå etter tiltak (1-5)'),
        nivaaBegrunnelseEtterTiltak: z
          .string()
          .optional()
          .describe('Begrunnelse for risikonivå etter tiltak'),
        ingenTiltak: z.boolean().optional(),
      },
      annotations: writeAnnotations,
    },
    async ({
      scenarioId,
      navn,
      beskrivelse,
      generelScenario,
      sannsynlighetsNivaa,
      sannsynlighetsNivaaBegrunnelse,
      konsekvensNivaa,
      konsekvensNivaaBegrunnelse,
      sannsynlighetsNivaaEtterTiltak,
      konsekvensNivaaEtterTiltak,
      nivaaBegrunnelseEtterTiltak,
      ingenTiltak,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        );
      }

      // UI-et krever begrunnelse når nivå er satt — valider før kall til backend
      if (sannsynlighetsNivaa !== undefined && !sannsynlighetsNivaaBegrunnelse?.trim()) {
        return toolError('sannsynlighetsNivaaBegrunnelse er påkrevd når sannsynlighetsNivaa er satt.');
      }
      if (konsekvensNivaa !== undefined && !konsekvensNivaaBegrunnelse?.trim()) {
        return toolError('konsekvensNivaaBegrunnelse er påkrevd når konsekvensNivaa er satt.');
      }

      const request = {
        pvkDokumentId: lockedPvkDokumentId,
        navn,
        beskrivelse,
        // #46: generelScenario er betinget slik at en oppdatering som utelater feltet bevarer
        // eksisterende verdi (via merged nedenfor), i stedet for å tvinge det til false. Default
        // false settes kun på create-stien.
        ...(generelScenario !== undefined ? { generelScenario } : {}),
        ...(sannsynlighetsNivaa !== undefined ? { sannsynlighetsNivaa } : {}),
        ...(sannsynlighetsNivaaBegrunnelse !== undefined
          ? { sannsynlighetsNivaaBegrunnelse }
          : {}),
        ...(konsekvensNivaa !== undefined ? { konsekvensNivaa } : {}),
        ...(konsekvensNivaaBegrunnelse !== undefined ? { konsekvensNivaaBegrunnelse } : {}),
        ...(sannsynlighetsNivaaEtterTiltak !== undefined
          ? { sannsynlighetsNivaaEtterTiltak }
          : {}),
        ...(konsekvensNivaaEtterTiltak !== undefined ? { konsekvensNivaaEtterTiltak } : {}),
        ...(nivaaBegrunnelseEtterTiltak !== undefined ? { nivaaBegrunnelseEtterTiltak } : {}),
        ...(ingenTiltak !== undefined ? { ingenTiltak } : {}),
      };

      try {
        let result: unknown;
        if (scenarioId) {
          const existing = await client.getRisikoscenario(scenarioId);
          const merged = { ...(isRecord(existing) ? existing : {}), id: scenarioId, ...request };
          result = await client.updateRisikoscenario(scenarioId, merged);
        } else {
          // Nye scenarioer er kravkoblede som standard (generelScenario=false). Ved oppdatering
          // bevares eksisterende verdi via merged over.
          result = await client.createRisikoscenario({ generelScenario: false, ...request });
        }
        const scenario = normalizeRisikoscenario(
          isRecord(result) ? result : { id: scenarioId, ...request },
        );

        pvkOperationsTotal.inc({ operation: scenarioId ? 'update_risikoscenario' : 'create_risikoscenario', status: 'ok' });

        return toolResult({
          preview: formatRisikoscenarioSection(scenario),
          action: scenarioId ? 'updated' : 'created',
          pvkDokumentId: lockedPvkDokumentId,
          scenario,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'delete_risikoscenario',
    {
      description:
        'Slett et risikoscenario fra PVK-dokumentet. Krever aktiv sesjonslås. ' +
        'Feiler med feilmelding hvis scenarioet har tilknyttede tiltak — disse må slettes ' +
        'eksplisitt med delete_tiltak først. Dette sikrer bevisst bekreftelse fra bruker.',
      inputSchema: {
        scenarioId: z.string().uuid().describe('UUID for risikoscenarioet som skal slettes'),
        kommentar: z
          .string()
          .min(1)
          .describe('Kort begrunnelse for slettingen. Lagres i backend sin auditlogg og er påkrevd av etterlevelse-backend.'),
      },
      annotations: destructiveWriteAnnotations,
    },
    async ({ scenarioId, kommentar }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      try {
        // Sjekk om scenarioet har tilknyttede tiltak — i så fall feiler vi
        const scenario = await client.getRisikoscenario(scenarioId);
        const tiltakIds = isRecord(scenario) && Array.isArray(scenario.tiltakIds)
          ? (scenario.tiltakIds as string[])
          : [];

        if (tiltakIds.length > 0) {
          return toolError(
            `Risikoscenarioet har ${tiltakIds.length} tilknyttet${tiltakIds.length === 1 ? '' : 'e'} tiltak som må slettes først.\n` +
            `Slett følgende tiltak med delete_tiltak, og slett deretter scenarioet på nytt:\n` +
            tiltakIds.map((id) => `  - ${id}`).join('\n'),
          );
        }

        await client.deleteRisikoscenario(scenarioId, kommentar);
        return toolResult({
          message: `Risikoscenario ${scenarioId} er slettet.`,
          scenarioId,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );


  instrumentedRegisterTool(server, 
    'delete_tiltak',
    {
      description: 'Slett et tiltak fra PVK-dokumentet. Krever aktiv sesjonslås. Fjerner automatisk koblingen til tilknyttede risikoscenarioer før sletting.',
      inputSchema: {
        tiltakId: z.string().uuid().describe('UUID for tiltaket som skal slettes'),
        kommentar: z
          .string()
          .min(1)
          .describe('Kort begrunnelse for slettingen. Lagres i backend sin auditlogg og er påkrevd av etterlevelse-backend.'),
      },
      annotations: destructiveWriteAnnotations,
    },
    async ({ tiltakId, kommentar }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) return guardError;

      try {
        // Fjern koblingen til alle tilknyttede risikoscenarioer før sletting
        const tiltak = await client.getTiltak(tiltakId);
        const risikoscenarioIds = isRecord(tiltak) && Array.isArray(tiltak.risikoscenarioIds)
          ? (tiltak.risikoscenarioIds as string[])
          : [];

        for (const scenarioId of risikoscenarioIds) {
          await client.removeTiltakFromRisikoscenario(scenarioId, tiltakId);
        }

        await client.deleteTiltak(tiltakId, kommentar);
        return toolResult({
          message: `Tiltak ${tiltakId} er slettet.`,
          tiltakId,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'write_tiltak',
    {
      description:
        'Opprett eller oppdater et tiltak, og koble det til ett eller flere risikoscenarioer. ' +
        'Krever aktiv sesjonslås (kall lock_document først). ' +
        `Ansvarlig person settes manuelt i ${etterlevelseFrontendUrl} (NAVident behandles ikke av agenten).`,
      inputSchema: {
        risikoscenarioIder: z
          .array(z.string().uuid())
          .min(1)
          .describe(
            'UUID-er for risikoscenarioene tiltaket skal kobles til (ett eller flere). Ved ' +
              'oppdatering synkroniseres koblingene: scenarioer som ikke er med i lista, fjernes.',
          ),
        tiltakId: z.string().uuid().optional().describe('UUID for tiltaket ved oppdatering'),
        navn: z.string().min(1).describe('Kort navn på tiltaket (ren tekst — markdown vises som tegn)'),
        beskrivelse: z.string().min(1).describe('Beskrivelse av tiltaket (ren tekst — markdown vises som tegn)'),
        frist: z.iso
          .date()
          .optional()
          .describe('Frist på format YYYY-MM-DD'),
        iverksatt: z
          .boolean()
          .optional()
          .describe('Sett til true når tiltaket er gjennomført'),
        iverksattDato: z.iso
          .date()
          .optional()
          .describe(
            'Iverksettingsdato på format YYYY-MM-DD. NB: ved oppretting med iverksatt=true setter ' +
              'backend datoen til i dag uavhengig av denne verdien.',
          ),
        iverksettingsKommentar: z
          .string()
          .optional()
          .describe('Kommentar om iverksettingen (fritekst).'),
      },
      annotations: writeAnnotations,
    },
    async ({
      risikoscenarioIder,
      tiltakId,
      navn,
      beskrivelse,
      frist,
      iverksatt,
      iverksattDato,
      iverksettingsKommentar,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const guardError = requireDocumentLock(ctx);
      if (guardError) {
        return guardError;
      }

      const { lockedPvkDokumentId } = ctx.tokenData;
      if (!lockedPvkDokumentId) {
        return toolError(
          `Ingen PVK-dokument funnet for dette etterlevelsesdokumentet. Opprett PVK-dokument i ${etterlevelseFrontendUrl} først.`,
        );
      }

      const scenarioIder = risikoscenarioIder as string[];

      const request = {
        pvkDokumentId: lockedPvkDokumentId,
        navn,
        beskrivelse,
        ...(frist !== undefined ? { frist } : {}),
        ...(iverksatt !== undefined ? { iverksatt } : {}),
        ...(iverksattDato !== undefined ? { iverksattDato } : {}),
        ...(iverksettingsKommentar !== undefined ? { iverksettingsKommentar } : {}),
      };

        try {
          let id: string;
          if (tiltakId) {
            const existing = await client.getTiltak(tiltakId);
            const existingRecord = isRecord(existing) ? existing : {};

            // Strip changeStamp, version og risikoscenarioIds (read-only i PUT; koblingen styres
            // via risikoscenario-endepunktene under).
            const {
              changeStamp: _cs,
              version: _v,
              risikoscenarioIds: _rs,
              ansvarlig: eksisterendeAnsvarlig,
              ansvarligTeam: eksisterendeAnsvarligTeam,
              ...cleanedExisting
            } = existingRecord;

            // Bevar ansvarlig/ansvarligTeam. GET returnerer dem som berikede objekter
            // (Resource/TeamResponse), men PUT forventer strenger (navIdent / team-id). Backendens
            // mergeInto erstatter hele objektet, så å droppe dem (som før) nullet ansvarlig ved
            // hver oppdatering — datatap for en ansvarlig en saksbehandler har satt i UI-et.
            // Vi konverterer tilbake til string-form og sender med; agenten setter aldri ansvarlig
            // selv, og navIdent eksponeres ikke i svaret (stripPersonalData).
            const bevartAnsvarlig = isRecord(eksisterendeAnsvarlig)
              ? asString(eksisterendeAnsvarlig.navIdent)
              : asString(eksisterendeAnsvarlig);
            const bevartAnsvarligTeam = isRecord(eksisterendeAnsvarligTeam)
              ? asString(eksisterendeAnsvarligTeam.id)
              : asString(eksisterendeAnsvarligTeam);

            const merged = {
              ...cleanedExisting,
              id: tiltakId,
              ...(bevartAnsvarlig ? { ansvarlig: bevartAnsvarlig } : {}),
              ...(bevartAnsvarligTeam ? { ansvarligTeam: bevartAnsvarligTeam } : {}),
              ...request,
            };
            await client.updateTiltak(tiltakId, merged);
            id = tiltakId;

            // Synkroniser scenario-koblingene mot ønsket sett: legg til nye, fjern fjernede.
            const naavaerende = Array.isArray(existingRecord.risikoscenarioIds)
              ? (existingRecord.risikoscenarioIds as unknown[]).filter(
                  (s): s is string => typeof s === 'string',
                )
              : [];
            for (const scenarioId of scenarioIder.filter((s) => !naavaerende.includes(s))) {
              await client.addTiltakToRisikoscenario(scenarioId, [id]);
            }
            for (const scenarioId of naavaerende.filter((s) => !scenarioIder.includes(s))) {
              await client.removeTiltakFromRisikoscenario(scenarioId, id);
            }
          } else {
            // Opprett under det første scenarioet, koble deretter til de øvrige.
            const created = await client.createTiltak(scenarioIder[0], request);
            const createdId = isRecord(created) ? asString(created.id) : undefined;
            if (!createdId) {
              return toolError('Tiltak ble opprettet men mangler ID i responsen.');
            }
            id = createdId;
            for (const scenarioId of scenarioIder.slice(1)) {
              await client.addTiltakToRisikoscenario(scenarioId, [id]);
            }
          }

          // Hent oppdatert tiltak så svaret viser alle scenario-koblingene.
          const result = await client.getTiltak(id);
          const tiltak = normalizeTiltak(isRecord(result) ? result : { id, ...request });

        pvkOperationsTotal.inc({ operation: tiltakId ? 'update_tiltak' : 'create_tiltak', status: 'ok' });

        return toolResult({
          preview: formatTiltakSection(tiltak),
          action: tiltakId ? 'updated' : 'created',
          pvkDokumentId: lockedPvkDokumentId,
          tiltak,
          result,
          reminder:
            'Husk å oppdatere scenarioets antatte risikonivå etter tiltak: kall write_risikoscenario med ' +
            'sannsynlighetsNivaaEtterTiltak, konsekvensNivaaEtterTiltak og nivaaBegrunnelseEtterTiltak ' +
            'når alle tiltak for scenarioet er lagt inn.',
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'get_my_teams',
    {
      description:
        'Hent team som den innloggede brukeren er medlem av (fra teamkatalogen via etterlevelse-backend). ' +
        'Returnerer id, name, productAreaId, productAreaName, nomAvdelingId og avdelingNavn per team. ' +
        'Bruk nomAvdelingId og avdelingNavn direkte når du oppretter eller oppdaterer etterlevelsesdokumentasjon.',
      inputSchema: {},
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const teams = await client.getMyTeams();
        if (teams.length === 0) {
          return toolResult({ teams: [], message: 'Ingen team funnet for innlogget bruker.' });
        }
        return toolResult({ teams });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'search_slack_channel',
    {
      description:
        'Søk etter Slack-kanaler via etterlevelse-backend (ingen ny integrasjon — bruker eksisterende Bot Token). ' +
        'Bruk dette for å finne kanal-ID til varslingsadresser. Returnerer id, name og numMembers.',
      inputSchema: {
        name: z.string().min(3).describe('Kanalnavn å søke på (minst 3 tegn)'),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ name }) => {
      try {
        const channels = await client.searchSlackChannels(name);
        if (channels.length === 0) {
          return toolResult({ channels: [], message: `Ingen Slack-kanaler funnet for "${name}".` });
        }
        return toolResult({ channels });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'list_nom_avdelinger',
    {
      description:
        'List alle avdelinger fra NOM (NAVs organisasjonsmaster) via etterlevelse-backend. ' +
        'Returnerer id og navn per avdeling, sortert alfabetisk. ' +
        'Brukes for å finne nomAvdelingId og avdelingNavn til etterlevelsesdokumentasjon.',
      inputSchema: {},
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const avdelinger = await client.listNomAvdelinger();
        if (avdelinger.length === 0) {
          return toolResult({ avdelinger: [], message: 'Ingen avdelinger funnet i NOM.' });
        }
        return toolResult({ avdelinger });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  instrumentedRegisterTool(server, 
    'create_etterlevelse_dokumentasjon',
    {
      description:
        'Opprett ny etterlevelsesdokumentasjon. Bruk get_my_teams for å hente riktige team-UUIDer først. ' +
        'etterlevelseNummer og etterlevelseDokumentVersjon settes automatisk (0 og 1). ' +
        'Etter oppretting: kall lock_document med den returnerte IDen for å låse sesjonen til det nye dokumentet.',
      inputSchema: {
        title: z.string().min(1).describe('Tittel på etterlevelsesdokumentasjonen'),
        beskrivelse: z
          .string()
          .describe(
            'Beskrivelse av systemet/løsningen — kontekst, målgruppe og formål. ' +
              'Hvis system-context.md finnes i repoet, bruk systembeskrivelsen derfra som utgangspunkt.',
          ),
        teams: z
          .array(z.string())
          .optional()
          .describe(
            'UUID-liste over team fra teamkatalogen som eier dokumentet (hentes via get_my_teams). ' +
              'Enten teams eller resources må ha minst ett element.',
          ),
        resources: z
          .array(z.string())
          .optional()
          .describe(
            'NAV-identer for enkeltpersoner som eier dokumentet. ' +
              'Brukes som fallback hvis get_my_teams returnerer tomt — legg da til brukerens egen NAV-ident. ' +
              'Enten teams eller resources må ha minst ett element.',
          ),
        nomAvdelingId: z
          .string()
          .min(1)
          .describe(
            'NOM-id for avdelingen som er ansvarlig (påkrevd av UI). ' +
              'Hentes fra get_my_teams-responsen (nomAvdelingId-feltet for valgt team).',
          ),
        avdelingNavn: z
          .string()
          .min(1)
          .describe(
            'Navn på avdelingen (påkrevd av UI). ' +
              'Hentes fra get_my_teams-responsen (avdelingNavn-feltet for valgt team).',
          ),
        varslingsadresser: z
          .array(varslingsadresseSchema)
          .min(1)
          .describe(
            'Varslingsadresser (påkrevd av UI — minst én). Bruk Slack-kanal for teamet. ' +
              'Finn Slack-kanal-ID via GET /api/team/slack/channel/search/{kanalnavn}.',
          ),
        behandlingIds: z
          .array(z.string())
          .optional()
          .describe(
            'UUID-liste over behandlinger fra behandlingskatalogen. ' +
              'Bruk search_behandlinger for å finne riktig UUID fra B-nummer eller navn.',
          ),
        behandlerPersonopplysninger: z
          .boolean()
          .describe('Angir om systemet behandler personopplysninger'),
        irrelevansFor: z
          .array(z.enum(irrelevansForCodes))
          .optional()
          .describe(
            'Egenskaper som IKKE er relevante for dette systemet. ' +
              'PERSONOPPLYSNINGER: behandler ikke personopplysninger. ' +
              'INTERN_SKJERMFLATE: ingen intern brukerflate. ' +
              'EKSTERN_SKJERMFLATE: ingen ekstern brukerflate. ' +
              'EGETUTVIKLETSYSTEM: drifter ikke egetutviklet system. ' +
              'VEDTAKSBEHANDLING: systemet fatter ikke vedtak. ' +
              'OKONOMISYSTEM: ingen økonomi/utbetaling.',
          ),
        prioritertKravNummer: z
          .array(z.string())
          .optional()
          .describe('Kravnumre (uten versjon) sortert etter prioritet'),
      },
      annotations: writeAnnotations,
    },
    async ({
      title,
      beskrivelse,
      teams,
      resources,
      nomAvdelingId,
      avdelingNavn,
      varslingsadresser,
      behandlingIds,
      behandlerPersonopplysninger,
      irrelevansFor,
      prioritertKravNummer,
    }) => {
      const writeGuardError = requireWriteEnabled();
      if (writeGuardError) return writeGuardError;

      const resolvedTeams = teams ?? [];
      const resolvedResources = resources ?? [];
      if (resolvedTeams.length === 0 && resolvedResources.length === 0) {
        return toolError(
          'Påkrevd: minst 1 team eller 1 person. ' +
            'Bruk get_my_teams for å finne team-UUID, eller legg til brukerens NAV-ident i resources.',
        );
      }

      try {
        const body = {
          title,
          beskrivelse,
          teams: resolvedTeams,
          resources: resolvedResources,
          nomAvdelingId,
          avdelingNavn,
          varslingsadresser,
          behandlingIds: behandlingIds ?? [],
          dpBehandlingIds: [],
          behandlerPersonopplysninger,
          irrelevansFor: irrelevansFor ?? [],
          prioritertKravNummer: prioritertKravNummer ?? [],
          etterlevelseNummer: 0,
          etterlevelseDokumentVersjon: 1,
          risikoeiere: [],
          gjenbrukBeskrivelse: '',
          tilgjengeligForGjenbruk: false,
          forGjenbruk: false,
          knpivotenhetIds: [],
          knpivotenhetNavn: [],
          status: 'UNDER_ARBEID',
        };

        const result = await client.createEtterlevelseDokumentasjon(body);
        const saved = isRecord(result) ? result : {};
        const id = asString(saved.id) ?? '';
        const etterlevelseNummer = asString(saved.etterlevelseNummer) ?? '';

        etterlevelseDocsCreatedTotal.inc();

        return toolResult({
          success: true,
          summary:
            `✅ Etterlevelsesdokumentasjon opprettet: ${title} (E${etterlevelseNummer})\n` +
            `ID: ${id}\n` +
            `\n` +
            `Kall lock_document("${id}") for å låse sesjonen til dette dokumentet.\n` +
            `\n` +
            `⚠️ Feltene nedenfor må fylles ut manuelt i UI-et av brukeren:\n` +
            `   • Enkeltpersoner med redigeringstilgang — ${etterlevelseFrontendUrl}/dokumentasjon/${id}/edit\n` +
            `   • Risikoeier — samme side\n` +
            `\n` +
            `Informer brukeren om dette før du fortsetter.`,
          etterlevelseDokumentasjonId: id,
          etterlevelseNummer,
          result,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
