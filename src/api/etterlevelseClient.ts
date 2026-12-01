import { config } from '../config.js';
import { upstreamErrorsTotal } from '../metrics.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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

function extractStringArray(value: unknown): string[] {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value
      .flatMap((item) => {
        if (typeof item === 'string') {
          return [item];
        }
        if (typeof item === 'number') {
          return [String(item)];
        }
        if (isRecord(item)) {
          return [
            asString(item.name),
            asString(item.navn),
            asString(item.team),
            asString(item.value),
            asString(item.code),
          ].filter((entry): entry is string => Boolean(entry));
        }
        return [];
      })
      .filter(Boolean);
  }

  if (isRecord(value)) {
    return extractStringArray(Object.values(value));
  }

  const text = asString(value);
  return text ? [text] : [];
}

function matchesFilter(value: string | undefined, filter: string | undefined): boolean {
  if (!filter) {
    return true;
  }

  return (value ?? '').toLowerCase().includes(filter.toLowerCase());
}

function matchesJsonFilter(value: unknown, filter: string | undefined): boolean {
  if (!filter) {
    return true;
  }

  return JSON.stringify(value ?? '').toLowerCase().includes(filter.toLowerCase());
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Etterlevelse API svarte 404');
}

interface SuksesskriterieBegrunnelseBody {
  suksesskriterieId: number;
  begrunnelse: string;
  suksesskriterieStatus: string;
  veiledning?: boolean;
  veiledningsTekst?: string;
  veiledningsTekst2?: string;
}

// Mapper en eksisterende suksesskriterie-begrunnelse fra GET-responsen til et eksplisitt
// request-shape, i stedet for å videresende hele det rå objektet (som gjør oppdateringen
// skjør mot ekstra/read-only felter og endringer i responsformat). Dropper elementer uten
// gyldig id/status — de er for korrupte til å sendes videre.
function toSuksesskriterieBegrunnelseBody(
  raw: Record<string, unknown>,
): SuksesskriterieBegrunnelseBody | null {
  const suksesskriterieId = Number(raw.suksesskriterieId);
  const suksesskriterieStatus = raw.suksesskriterieStatus;
  if (!Number.isFinite(suksesskriterieId) || typeof suksesskriterieStatus !== 'string' || !suksesskriterieStatus) {
    return null;
  }

  const body: SuksesskriterieBegrunnelseBody = {
    suksesskriterieId,
    begrunnelse: typeof raw.begrunnelse === 'string' ? raw.begrunnelse : '',
    suksesskriterieStatus,
  };
  if (typeof raw.veiledning === 'boolean') {
    body.veiledning = raw.veiledning;
  }
  if (typeof raw.veiledningsTekst === 'string') {
    body.veiledningsTekst = raw.veiledningsTekst;
  }
  if (typeof raw.veiledningsTekst2 === 'string') {
    body.veiledningsTekst2 = raw.veiledningsTekst2;
  }
  return body;
}

// Bærer HTTP-statuskoden videre slik at kallere kan skille feiltyper fra hverandre
// og reagere deretter (f.eks. 403 for manglende team/ressurser på dokumentet).
export class EtterlevelseApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'EtterlevelseApiError';
  }
}

export interface BehandlingensLivsloepFil {
  navn: string;
  type: 'image/png' | 'image/jpeg' | 'application/pdf';
  innhold: string;
}

export class EtterlevelseClient {
  constructor(
    private readonly accessToken: string,
    private readonly baseUrl: string = config.api.etterlevelseBaseUrl,
  ) {}

  private async get(path: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    const bodyText = await response.text();
    let payload: unknown = null;
    if (bodyText) {
      try {
        payload = JSON.parse(bodyText);
      } catch {
        payload = bodyText;
      }
    }

    if (!response.ok) {
      upstreamErrorsTotal.inc({ backend: 'etterlevelse' });
      throw new EtterlevelseApiError(`Etterlevelse API svarte ${response.status}: ${bodyText}`, response.status);
    }

    return payload;
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: JSON.stringify(body),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      upstreamErrorsTotal.inc({ backend: 'etterlevelse' });
      throw new EtterlevelseApiError(`Etterlevelse API svarte ${response.status}: ${bodyText}`, response.status);
    }
    return bodyText ? (JSON.parse(bodyText) as unknown) : null;
  }

  private async put(path: string, body: unknown): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: JSON.stringify(body),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      upstreamErrorsTotal.inc({ backend: 'etterlevelse' });
      throw new EtterlevelseApiError(`Etterlevelse API svarte ${response.status}: ${bodyText}`, response.status);
    }
    return bodyText ? (JSON.parse(bodyText) as unknown) : null;
  }

  private async delete(path: string, comment: string): Promise<void> {
    // Backend krever en slettekommentar som query-param `comment` på alle delete-endepunkter
    // (DeleteCommentFilter i etterlevelse-backend). Uten den svarer API-et 500 «Delete comment
    // is required».
    const url = new URL(`${this.baseUrl}${path}`);
    url.searchParams.set('comment', comment);
    const response = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
      },
    });
    if (!response.ok) {
      const bodyText = await response.text();
      throw new Error(`Etterlevelse API svarte ${response.status}: ${bodyText}`);
    }
  }

  private async graphql(query: string, variables?: Record<string, unknown>): Promise<unknown> {
    const url = new URL(`${this.baseUrl.replace(/\/api\/?$/, '')}/graphql`);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });

    const bodyText = await response.text();
    if (!response.ok) {
      upstreamErrorsTotal.inc({ backend: 'etterlevelse' });
      throw new Error(`Etterlevelse GraphQL svarte ${response.status}: ${bodyText}`);
    }

    let payload: unknown = null;
    if (bodyText) {
      try {
        payload = JSON.parse(bodyText);
      } catch {
        payload = bodyText;
      }
    }

    if (isRecord(payload) && payload['errors']) {
      throw new Error(`GraphQL-feil: ${JSON.stringify(payload['errors'])}`);
    }

    return isRecord(payload) ? payload['data'] : payload;
  }

  async listEtterlevelseDokumentasjoner(input: { search?: string; team?: string }): Promise<unknown[]> {
    let payload: unknown;

    if (input.team) {
      // Slå opp team-UUID fra navn, deretter bruk dedikert team-søk-endepunkt
      const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      let teamId: string;
      if (UUID_PATTERN.test(input.team)) {
        teamId = input.team;
      } else {
        const teamSearch = await this.get(`/team/search/${encodeURIComponent(input.team)}`);
        const teamItems = extractArray<Record<string, unknown>>(teamSearch);
        if (teamItems.length === 0) {
          return [];
        }
        teamId = asString(teamItems[0]!['id']) ?? '';
      }
      payload = await this.get(`/etterlevelsedokumentasjon/search/team/${teamId}`, {
        pageNumber: 0,
        pageSize: 200,
      });
    } else {
      payload = await this.get('/etterlevelsedokumentasjon', {
        sistRedigert: 10,
        pageNumber: 0,
        pageSize: 50,
      });
    }

    const items = extractArray<Record<string, unknown>>(payload);
    return items
      .map((item) => {
        const title = asString(item.title) ?? asString(item.navn) ?? 'Uten tittel';
        const etterlevelseNummer = asString(item.etterlevelseNummer) ?? '';
        const teams = extractStringArray(item.teams ?? item.team);

        return {
          id: asString(item.id) ?? '',
          title,
          etterlevelseNummer,
          teams,
        };
      })
      .filter((item) => {
        const searchHaystack = `${item.id} ${item.title} ${item.etterlevelseNummer}`;
        return matchesFilter(searchHaystack, input.search);
      });
  }

  async getEtterlevelseDokumentasjon(id: string): Promise<unknown> {
    const data = await this.graphql(
      `query GetEtterlevelseDokumentasjon($id: ID!) {
        etterlevelseDokumentasjon(filter: { id: $id }) {
          content {
            id title etterlevelseNummer teams
            beskrivelse behandlerPersonopplysninger
            irrelevansFor { code }
            behandlingIds
            prioritertKravNummer
            behandlinger { id navn }
            etterlevelser {
              id kravNummer kravVersjon etterleves status statusBegrunnelse
              suksesskriterieBegrunnelser {
                suksesskriterieId begrunnelse suksesskriterieStatus
                veiledning veiledningsTekst veiledningsTekst2
              }
            }
          }
        }
      }`,
      { id },
    );
    if (isRecord(data) && isRecord(data['etterlevelseDokumentasjon'])) {
      const content = extractArray(data['etterlevelseDokumentasjon']['content']);
      return content[0] ?? null;
    }
    return data;
  }

  async getEtterlevelseDokumentasjonStatus(id: string): Promise<unknown> {
    const data = await this.graphql(
      `query GetEtterlevelseDokumentasjonStatus($id: ID!) {
        etterlevelseDokumentasjon(filter: { id: $id }) {
          content {
            id title etterlevelseNummer teams
            behandlerPersonopplysninger
            irrelevansFor { code }
            behandlingIds
            prioritertKravNummer
            etterlevelser {
              kravNummer kravVersjon etterleves status
              suksesskriterieBegrunnelser {
                suksesskriterieId suksesskriterieStatus
              }
            }
          }
        }
      }`,
      { id },
    );
    if (isRecord(data) && isRecord(data['etterlevelseDokumentasjon'])) {
      const content = extractArray(data['etterlevelseDokumentasjon']['content']);
      return content[0] ?? null;
    }
    return data;
  }

  async getEtterlevelseDokumentasjonRaw(id: string): Promise<any> {
    return this.get(`/etterlevelsedokumentasjon/${id}`);
  }

  async updateEtterlevelseDokumentasjon(id: string, body: object): Promise<any> {
    return this.put(`/etterlevelsedokumentasjon/${id}`, body);
  }

  async listKrav(input: {
    relevansFor?: string;
    tema?: string;
    etterlevelseDokumentasjonId?: string;
    tagger?: string[];
  }): Promise<unknown[]> {
    if (input.etterlevelseDokumentasjonId) {
      const hasTagger = Boolean(input.tagger && input.tagger.length > 0);
      const query = hasTagger
        ? `query ListKrav($etterlevelseDokumentasjonId: ID!, $tagger: [String!]) {
            krav(filter: { gjeldendeKrav: true, etterlevelseDokumentasjonId: $etterlevelseDokumentasjonId, tagger: $tagger }) {
              content { kravNummer kravVersjon navn status tagger relevansFor { code shortName } }
            }
          }`
        : `query ListKrav($etterlevelseDokumentasjonId: ID!) {
            krav(filter: { gjeldendeKrav: true, etterlevelseDokumentasjonId: $etterlevelseDokumentasjonId }) {
              content { kravNummer kravVersjon navn status tagger relevansFor { code shortName } }
            }
          }`;
      const variables: Record<string, unknown> = {
        etterlevelseDokumentasjonId: input.etterlevelseDokumentasjonId,
        ...(hasTagger ? { tagger: input.tagger } : {}),
      };
      const data = await this.graphql(query, variables);
      if (isRecord(data) && isRecord(data['krav'])) {
        return extractArray<Record<string, unknown>>(data['krav']['content'])
          .filter((item) => matchesJsonFilter(item.relevansFor, input.relevansFor));
      }
      return [];
    }

    // Uten dokument: samme gjeldende krav som backend gir et dokument (AKTIV og UNDER_ARBEID, nyeste
    // versjon), med relevansFor og tagger slik at kallere kan avgjøre relevans selv. Filter med
    // pageSize 0 gir alle treff uten paginering.
    const variableDefinitions: string[] = [];
    const filterParts = ['gjeldendeKrav: true'];
    const variables: Record<string, unknown> = {};
    if (input.tagger && input.tagger.length > 0) {
      variableDefinitions.push('$tagger: [String!]');
      filterParts.push('tagger: $tagger');
      variables.tagger = input.tagger;
    }
    if (input.tema) {
      variableDefinitions.push('$tema: String');
      filterParts.push('tema: $tema');
      variables.tema = input.tema;
    }
    const signature = variableDefinitions.length > 0 ? `(${variableDefinitions.join(', ')})` : '';
    const query = `query ListGjeldendeKrav${signature} {
        krav(filter: { ${filterParts.join(', ')} }) {
          content { id kravNummer kravVersjon navn status tagger relevansFor { code shortName } }
        }
      }`;
    const data = await this.graphql(query, variables);
    if (isRecord(data) && isRecord(data['krav'])) {
      return extractArray<Record<string, unknown>>(data['krav']['content'])
        .filter((item) => matchesJsonFilter(item.relevansFor, input.relevansFor));
    }
    return [];
  }

  // Alle versjoner av et krav, med status og tagger. Backend svarer med en tom side
  // når kravnummeret ikke finnes.
  async getKravVersjoner(kravnummer: number): Promise<Array<Record<string, unknown>>> {
    const payload = await this.get(`/krav/kravnummer/${kravnummer}`);
    return extractArray<Record<string, unknown>>(payload);
  }

  async getKrav(id: string): Promise<unknown> {
    const kravnummerMatch = /^K?(\d+)\.(\d+)$/i.exec(id.trim());
    if (kravnummerMatch) {
      const [, nummer, versjon] = kravnummerMatch;
      return this.get(`/krav/kravnummer/${nummer}/${versjon}`);
    }

    return this.get(`/krav/${id}`);
  }

  async getEtterlevelse(input: {
    etterlevelseDokumentasjonId: string;
    kravNummer: number;
    kravVersjon: number;
  }): Promise<unknown> {
    const payload = await this.get(
      `/etterlevelse/etterlevelseDokumentasjon/${input.etterlevelseDokumentasjonId}/${input.kravNummer}`,
    );
    // Filter client-side på kravVersjon
    const items = extractArray<Record<string, unknown>>(payload);
    return items.find((item) => Number(item.kravVersjon) === input.kravVersjon) ?? null;
  }

  // Sender den fullstendige etterlevelse-body-en til backend, enten som PUT mot en
  // eksisterende etterlevelse, eller som POST hvis kravet ikke har en etterlevelse
  // fra før.
  //
  // Merk: EtterlevelseRequest-DTO-en på backend har ikke noe version-felt, og
  // backends ObjectMapper er konfigurert med FAIL_ON_UNKNOWN_PROPERTIES=false —
  // et evt. version-felt i body blir dermed stille ignorert. Backend gjør ingen
  // egen sjekk av versjon fra klienten (se writeEtterlevelseWithVersionCheck for
  // hvordan vi likevel oppdager samtidig redigering på klientsiden).
  private async putOrPostEtterlevelse(
    existing: unknown,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    if (isRecord(existing) && typeof existing.id === 'string') {
      // id må være i body — API-et validerer at path-id og body-id stemmer overens
      body.id = existing.id;
      return this.put(`/etterlevelse/${existing.id}`, body);
    }

    return this.post('/etterlevelse', body);
  }

  // Leser eksisterende etterlevelse, bygger request-body via buildBody, og skriver.
  //
  // Optimistisk låsing gjøres på KLIENTSIDEN, ikke av backend: backend laster
  // etterlevelsen på nytt fra databasen og lagrer i samme transaksjon på
  // PUT /etterlevelse/{id} (se EtterlevelseService.save), så en versjon sendt fra
  // klienten kan aldri utløse en konflikt der. Hvis expectedVersion er oppgitt
  // (fra en tidligere lesing, f.eks. via get_etterlevelse eller
  // get_krav_for_gjennomgang), sjekker vi derfor selv om den ferske lesingen rett
  // før skriving har samme version. Avviker den, har noen andre — f.eks. en bruker
  // i etterlevelse-frontend — endret kravet i mellomtiden, og vi avbryter i stedet
  // for å risikere å overskrive endringen deres stille.
  //
  // VIKTIG begrensning: dette er en preflight-sjekk, IKKE en atomisk låsing. GET-et
  // over og PUT/POST-et under er separate HTTP-kall, så en annen skriver kan i
  // prinsippet endre kravet i vinduet mellom dem — backend tilbyr ingen atomisk
  // compare-and-set. Sjekken reduserer derfor risikovinduet betydelig (fra "hele
  // sesjonens levetid" til millisekunder rundt selve skrivingen), men eliminerer
  // det ikke fullstendig. Å lukke det helt krever en endring i backend (f.eks.
  // If-Match/ETag-støtte på PUT-endepunktet).
  //
  // 403 Forbidden fra backend for dette endepunktet skyldes bekreftet KUN manglende
  // team/ressurser på etterlevelsesdokumentasjonen (se EtterlevelseController) —
  // ikke versjonskonflikt — så vi videresender backends feilmelding uendret i det
  // tilfellet i stedet for å gjette på årsak.
  private async writeEtterlevelseWithVersionCheck(
    fetchExisting: () => Promise<unknown>,
    buildBody: (existing: unknown) => Record<string, unknown>,
    expectedVersion?: number,
  ): Promise<unknown> {
    const existing = await fetchExisting();

    if (expectedVersion !== undefined) {
      const currentVersion = isRecord(existing) && typeof existing.version === 'number'
        ? existing.version
        : undefined;
      if (currentVersion !== undefined && currentVersion !== expectedVersion) {
        throw new EtterlevelseApiError(
          `Kravet er endret av noen andre siden du sist leste det (forventet version ${expectedVersion}, ` +
            `fant ${currentVersion}). Dette skjer typisk hvis en bruker jobber med det samme kravet i ` +
            'etterlevelse-frontend samtidig. Les inn kravet på nytt (get_etterlevelse), vurder de nye ' +
            'endringene, og prøv skrivingen igjen.',
          409,
        );
      }
    }

    const body = buildBody(existing);
    return this.putOrPostEtterlevelse(existing, body);
  }

  // Bygger request-body for ETT suksesskriterium, basert på en gitt snapshot av
  // eksisterende etterlevelse. Backend erstatter hele suksesskriterieBegrunnelser-
  // listen ved oppdatering (EtterlevelseRequest.mergeInto gjør ingen fletting av
  // lister). Flett derfor inn eksisterende SK-er som ikke er del av dette kallet,
  // slik at de ikke slettes. Rører ikke krav-nivå status/statusBegrunnelse — de
  // videreføres uendret fra eksisterende etterlevelse.
  private buildSuksesskriteriumBody(
    existing: unknown,
    input: {
      etterlevelseDokumentasjonId: string;
      kravNummer: number;
      kravVersjon: number;
      suksesskriterieId: number;
      begrunnelse: string;
      suksesskriterieStatus: 'UNDER_ARBEID' | 'IKKE_RELEVANT' | 'IKKE_OPPFYLT';
    },
  ): Record<string, unknown> {
    const existingSKBs =
      isRecord(existing) && Array.isArray(existing.suksesskriterieBegrunnelser)
        ? (existing.suksesskriterieBegrunnelser as Record<string, unknown>[])
        : [];
    const untouchedExistingSKBs = existingSKBs
      .filter((skb) => Number(skb.suksesskriterieId) !== input.suksesskriterieId)
      .map(toSuksesskriterieBegrunnelseBody)
      .filter((skb): skb is SuksesskriterieBegrunnelseBody => skb !== null);
    const updatedSKB: SuksesskriterieBegrunnelseBody = {
      suksesskriterieId: input.suksesskriterieId,
      begrunnelse: input.begrunnelse,
      suksesskriterieStatus: input.suksesskriterieStatus,
    };
    const suksesskriterieBegrunnelser = [...untouchedExistingSKBs, updatedSKB];

    // Viderefør eksisterende krav-nivå status uendret. Finnes ingen etterlevelse
    // fra før, opprettes den som UNDER_REDIGERING (kravet er nå under arbeid).
    const etterlevelseStatus = isRecord(existing) && typeof existing.status === 'string'
      ? existing.status
      : 'UNDER_REDIGERING';
    const statusBegrunnelse = isRecord(existing) && typeof existing.statusBegrunnelse === 'string'
      ? existing.statusBegrunnelse
      : '';
    const etterleves = isRecord(existing) && typeof existing.etterleves === 'boolean'
      ? existing.etterleves
      : true;

    return {
      etterlevelseDokumentasjonId: input.etterlevelseDokumentasjonId,
      kravNummer: input.kravNummer,
      kravVersjon: input.kravVersjon,
      etterleves,
      status: etterlevelseStatus,
      statusBegrunnelse,
      suksesskriterieBegrunnelser,
    };
  }

  // Skriver begrunnelsen for ETT suksesskriterium om gangen. Se
  // writeEtterlevelseWithVersionCheck for håndtering av samtidig redigering
  // (f.eks. fra etterlevelse-frontend) via expectedVersion.
  async writeSuksesskriterium(input: {
    etterlevelseDokumentasjonId: string;
    kravNummer: number;
    kravVersjon: number;
    suksesskriterieId: number;
    begrunnelse: string;
    suksesskriterieStatus: 'UNDER_ARBEID' | 'IKKE_RELEVANT' | 'IKKE_OPPFYLT';
    expectedVersion?: number;
  }): Promise<unknown> {
    return this.writeEtterlevelseWithVersionCheck(
      () =>
        this.getEtterlevelse({
          etterlevelseDokumentasjonId: input.etterlevelseDokumentasjonId,
          kravNummer: input.kravNummer,
          kravVersjon: input.kravVersjon,
        }),
      (existing) => this.buildSuksesskriteriumBody(existing, input),
      input.expectedVersion,
    );
  }

  // Bygger request-body for en krav-status-oppdatering, basert på en gitt snapshot
  // av eksisterende etterlevelse. Rører ikke suksesskriterieBegrunnelser-listen —
  // den sendes uendret videre (mappet til eksplisitt request-shape) slik at den
  // ikke slettes ved PUT.
  private buildKravStatusBody(
    existing: unknown,
    input: {
      etterlevelseDokumentasjonId: string;
      kravNummer: number;
      kravVersjon: number;
      status: 'UNDER_ARBEID' | 'IKKE_RELEVANT';
      statusBegrunnelse?: string;
    },
  ): Record<string, unknown> {
    // Etterlevelse-status: UNDER_REDIGERING er gyldig for det øverste statusfeltet.
    // UNDER_ARBEID er kun gyldig for suksesskriterieStatus.
    const etterlevelseStatus = input.status === 'UNDER_ARBEID' ? 'UNDER_REDIGERING' : input.status;

    const existingSKBs =
      isRecord(existing) && Array.isArray(existing.suksesskriterieBegrunnelser)
        ? (existing.suksesskriterieBegrunnelser as Record<string, unknown>[])
        : [];
    const suksesskriterieBegrunnelser = existingSKBs
      .map(toSuksesskriterieBegrunnelseBody)
      .filter((skb): skb is SuksesskriterieBegrunnelseBody => skb !== null);

    return {
      etterlevelseDokumentasjonId: input.etterlevelseDokumentasjonId,
      kravNummer: input.kravNummer,
      kravVersjon: input.kravVersjon,
      etterleves: input.status !== 'IKKE_RELEVANT',
      status: etterlevelseStatus,
      statusBegrunnelse: input.statusBegrunnelse ?? '',
      suksesskriterieBegrunnelser,
    };
  }

  // Oppdaterer kun krav-nivå status/statusBegrunnelse. Se
  // writeEtterlevelseWithVersionCheck for håndtering av samtidig redigering
  // (f.eks. fra etterlevelse-frontend) via expectedVersion.
  async writeKravStatus(input: {
    etterlevelseDokumentasjonId: string;
    kravNummer: number;
    kravVersjon: number;
    status: 'UNDER_ARBEID' | 'IKKE_RELEVANT';
    statusBegrunnelse?: string;
    expectedVersion?: number;
  }): Promise<unknown> {
    return this.writeEtterlevelseWithVersionCheck(
      () =>
        this.getEtterlevelse({
          etterlevelseDokumentasjonId: input.etterlevelseDokumentasjonId,
          kravNummer: input.kravNummer,
          kravVersjon: input.kravVersjon,
        }),
      (existing) => this.buildKravStatusBody(existing, input),
      input.expectedVersion,
    );
  }

  async deleteEtterlevelse(id: string, comment: string): Promise<void> {
    await this.delete(`/etterlevelse/${id}`, comment);
  }
  async getPvkDokument(etterlevelseDokumentasjonId: string): Promise<unknown | null> {
    try {
      return await this.get(
        `/pvkdokument/etterlevelsedokument/${encodeURIComponent(etterlevelseDokumentasjonId)}`,
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async createPvkDokument(
    etterlevelseDokumentasjonId: string,
    behovsvurdering: { pvkVurdering: string; pvkVurderingsBegrunnelse?: string },
  ): Promise<unknown> {
    // pvkVurdering sendes i POST-body (PvkDokumentRequest.pvkVurdering) slik at dokumentet
    // aldri fødes som UNDEFINED. Et UNDEFINED-dokument låses i frontend (skalHaPvkDokument i
    // pvkDokumentUtils.ts) og blir utilgjengelig i UI-et. Se issue #47.
    return this.post('/pvkdokument', {
      etterlevelseDokumentId: etterlevelseDokumentasjonId,
      pvkVurdering: behovsvurdering.pvkVurdering,
      ...(behovsvurdering.pvkVurderingsBegrunnelse !== undefined
        ? { pvkVurderingsBegrunnelse: behovsvurdering.pvkVurderingsBegrunnelse }
        : {}),
    });
  }

  async deletePvkDokument(pvkDokumentId: string, comment: string): Promise<void> {
    await this.delete(`/pvkdokument/${pvkDokumentId}`, comment);
  }

  async getPvkDokumentById(pvkDokumentId: string): Promise<unknown> {
    return this.get(`/pvkdokument/${pvkDokumentId}`);
  }

  // Henter en codelist (f.eks. YTTERLIGERE_EGENSKAPER) fra backend. Codelists er data, ikke
  // kode — verdiene ligger i en admin-redigerbar DB-tabell — så dette er eneste kilde til
  // sannhet. GET /codelist/{listName} returnerer [{ list, code, shortName, description, ... }].
  // Returnerer kode + etikett (navn/beskrivelse) så kallere kan vise meningsfulle valg, ikke
  // bare rå koder.
  async getCodelist(
    listName: string,
  ): Promise<Array<{ code: string; navn: string | null; beskrivelse: string | null }>> {
    const payload = await this.get(`/codelist/${encodeURIComponent(listName)}`);
    // Avvis uventet svarform (f.eks. kontraktbrudd eller feilrespons) i stedet for å tolke den
    // som en tom codelist. Ellers ville en kaller feilaktig få «ugyldig kode», og en tom
    // input kunne skrives uten at valideringen faktisk hadde en codelist å validere mot.
    if (!Array.isArray(payload)) {
      throw new Error(
        `Uventet svar fra codelist-endepunktet for ${listName}: forventet en liste, fikk ${typeof payload}.`,
      );
    }
    return payload
      .filter(isRecord)
      .map((item) => ({
        code: asString(item.code) ?? '',
        navn: asString(item.shortName) ?? null,
        beskrivelse: asString(item.description) ?? null,
      }))
      .filter((entry) => entry.code !== '');
  }

  async patchPvkDokument(pvkDokumentId: string, patch: Record<string, unknown>): Promise<unknown> {
    const existing = await this.getPvkDokumentById(pvkDokumentId);
    if (!isRecord(existing)) {
      throw new Error(`Fant ikke PVK-dokument med id ${pvkDokumentId}`);
    }

    // Skill-gotcha: strip read-only-felter som backend avviser i PUT
    const { changeStamp: _cs, currentEtterlevelseDokumentVersjon: _cev, ...cleaned } = existing;

    // Skill-gotcha: ytterligereEgenskaper returneres som [{code, ...}] fra GET
    // men MÅ sendes som ['KODE1', 'KODE2'] — ellers 400 deserialization-feil
    if (Array.isArray(cleaned.ytterligereEgenskaper)) {
      cleaned.ytterligereEgenskaper = cleaned.ytterligereEgenskaper.map((e: unknown) =>
        isRecord(e) ? asString(e.code) : e,
      ).filter(Boolean);
    }

    // Skill-gotcha: antallInnsendingTilPvo MÅ være 0, ikke null
    if (cleaned.antallInnsendingTilPvo === null || cleaned.antallInnsendingTilPvo === undefined) {
      cleaned.antallInnsendingTilPvo = 0;
    }

    const body = {
      ...cleaned,
      ...patch,
      id: asString(existing.id) ?? pvkDokumentId,
      update: true,
    };

    return this.put(`/pvkdokument/${pvkDokumentId}`, body);
  }

  async getBehandlingensLivsloep(etterlevelseDokumentasjonId: string): Promise<unknown | null> {
    try {
      return await this.get(
        `/behandlingenslivslop/etterlevelsedokument/${encodeURIComponent(etterlevelseDokumentasjonId)}`,
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async deleteBehandlingensLivsloep(livsloepId: string, comment: string): Promise<void> {
    await this.delete(`/behandlingenslivslop/${livsloepId}`, comment);
  }

  async upsertBehandlingensLivsloep(
    etterlevelseDokumentasjonId: string,
    beskrivelse: string,
    filer?: BehandlingensLivsloepFil[],
  ): Promise<unknown> {
    const existing = await this.getBehandlingensLivsloep(etterlevelseDokumentasjonId);
    const existingId =
      existing && isRecord(existing) && typeof existing.id === 'string' ? existing.id : undefined;
    const isUpdate = Boolean(existingId);

    const reqBody: Record<string, unknown> = {
      etterlevelseDokumentasjonId,
      beskrivelse,
      update: isUpdate,
      // Skill-gotcha: backend krasjer med NullPointerException hvis filer er null/undefined
      filer: [],
      ...(existingId ? { id: existingId } : {}),
    };

    const formData = new FormData();
    formData.append('request', new Blob([JSON.stringify(reqBody)], { type: 'application/json' }));

    // Backend merge semantics for PUT without filer parts may require callers to resend files
    // when existing attachments must be preserved.
    for (const fil of filer ?? []) {
      formData.append(
        'filer',
        new Blob([Buffer.from(fil.innhold, 'base64')], { type: fil.type }),
        fil.navn,
      );
    }

    const url = new URL(
      isUpdate
        ? `${this.baseUrl}/behandlingenslivslop/${existingId}`
        : `${this.baseUrl}/behandlingenslivslop`,
    );
    const response = await fetch(url, {
      method: isUpdate ? 'PUT' : 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: formData,
    });

    const bodyText = await response.text();
    if (!response.ok) {
      upstreamErrorsTotal.inc({ backend: 'etterlevelse' });
      throw new Error(`Etterlevelse API svarte ${response.status}: ${bodyText}`);
    }

    if (!bodyText) {
      return null;
    }

    try {
      return JSON.parse(bodyText) as unknown;
    } catch {
      return bodyText;
    }
  }

  async getBehandlingensArtOgOmfang(etterlevelseDokumentasjonId: string): Promise<unknown | null> {
    try {
      return await this.get(
        `/behandlingens-art-og-omfang/etterlevelsedokument/${etterlevelseDokumentasjonId}`,
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async upsertBehandlingensArtOgOmfang(
    etterlevelseDokumentasjonId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    const existing = await this.getBehandlingensArtOgOmfang(etterlevelseDokumentasjonId);
    const existingId =
      existing && isRecord(existing) && typeof existing.id === 'string' ? existing.id : undefined;
    const isUpdate = Boolean(existingId);

    const body = {
      etterlevelseDokumentasjonId,
      ...data,
      update: isUpdate,
      ...(existingId ? { id: existingId } : {}),
    };

    return isUpdate
      ? this.put(`/behandlingens-art-og-omfang/${existingId}`, body)
      : this.post('/behandlingens-art-og-omfang', body);
  }

  async getRisikoscenarioer(pvkDokumentId: string): Promise<unknown[]> {
    const payload = await this.get(
      `/risikoscenario/pvkdokument/${encodeURIComponent(pvkDokumentId)}/ALL`,
    );
    // Merk: backend-GET-endepunktet populerer ikke relevanteKravNummer (kravkoblinger).
    // Kravkoblinger er synlige i responsen fra addRelevantKrav (link_krav_to_risikoscenario),
    // men ikke fra list- eller enkelt-GET-endepunktene.
    return extractArray(payload);
  }

  async getRisikoscenario(id: string): Promise<unknown | null> {
    try {
      return await this.get(`/risikoscenario/${id}`);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async createRisikoscenario(request: object): Promise<unknown> {
    return this.post('/risikoscenario', request);
  }

  async updateRisikoscenario(id: string, request: object): Promise<unknown> {
    return this.put(`/risikoscenario/${id}`, request);
  }

  async deleteRisikoscenario(id: string, comment: string): Promise<void> {
    await this.delete(`/risikoscenario/${id}`, comment);
  }

  async removeTiltakFromRisikoscenario(scenarioId: string, tiltakId: string): Promise<void> {
    await this.put(`/risikoscenario/${scenarioId}/removeTiltak/${tiltakId}`, {});
  }

  async removeKravFromRisikoscenario(scenarioId: string, kravnummer: number): Promise<void> {
    await this.put(`/risikoscenario/${scenarioId}/removeKrav/${kravnummer}`, {});
  }

  async createTiltak(risikoscenarioId: string, request: object): Promise<unknown> {
    return this.post(`/tiltak/risikoscenario/${risikoscenarioId}`, request);
  }

  // Kobler et eksisterende tiltak til ett eller flere risikoscenarioer. Relasjonen håndteres via
  // risikoscenario-endepunktene (parallelt til addRelevantKrav), ikke via tiltak-body.
  async addTiltakToRisikoscenario(risikoscenarioId: string, tiltakIds: string[]): Promise<unknown> {
    return this.put('/risikoscenario/update/addRelevanteTiltak', { risikoscenarioId, tiltakIds });
  }

  async getTiltakForPvkDokument(pvkDokumentId: string): Promise<any[]> {
    const payload = await this.get(
      `/tiltak/pvkdokument/${encodeURIComponent(pvkDokumentId)}`,
      { pageSize: 200 },
    );
    return extractArray(payload);
  }

  async updateTiltak(id: string, request: object): Promise<unknown> {
    return this.put(`/tiltak/${id}`, request);
  }

  async deleteTiltak(id: string, comment: string): Promise<void> {
    await this.delete(`/tiltak/${id}`, comment);
  }

  async getTiltak(id: string): Promise<unknown | null> {
    try {
      return await this.get(`/tiltak/${id}`);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async linkKravToRisikoscenarioer(kravnummer: number, risikoscenarioIder: string[]): Promise<any> {
    return this.put('/risikoscenario/update/addRelevantKrav', { kravnummer, risikoscenarioIder });
  }

  async searchSlackChannels(name: string): Promise<Array<{ id: string; name: string; numMembers?: number }>> {
    const payload = await this.get(`/team/slack/channel/search/${encodeURIComponent(name)}`);
    const items = extractArray<Record<string, unknown>>(payload);
    return items.map((item) => ({
      id: asString(item.id) ?? '',
      name: asString(item.name) ?? '',
      numMembers: typeof item.numMembers === 'number' ? item.numMembers : undefined,
    }));
  }

  async listNomAvdelinger(): Promise<Array<{ id: string; navn: string }>> {
    const payload = await this.get('/nom/avdelinger');
    const items = extractArray<Record<string, unknown>>(payload);
    return items
      .map((item) => ({
        id: asString(item.id) ?? '',
        navn: asString(item.navn) ?? '',
      }))
      .filter((a) => a.id && a.navn)
      .sort((a, b) => a.navn.localeCompare(b.navn, 'nb'));
  }

  async getMyTeams(): Promise<
    Array<{
      id: string;
      name: string;
      productAreaId?: string;
      productAreaName?: string;
      nomAvdelingId?: string;
      avdelingNavn?: string;
    }>
  > {
    const payload = await this.get('/team', { myTeams: 'true' });
    const items = extractArray<Record<string, unknown>>(payload);

    const teams = items.map((item) => ({
      id: asString(item.id) ?? '',
      name: asString(item.name) ?? asString(item.navn) ?? '',
      productAreaId: asString(item.productAreaId),
      productAreaName: asString(item.productAreaName),
    }));

    // Berik med avdelingsinformasjon fra produktområdet
    const paIds = [...new Set(teams.map((t) => t.productAreaId).filter((id): id is string => !!id))];
    const paMap = new Map<string, { nomAvdelingId?: string; avdelingNavn?: string }>();
    await Promise.all(
      paIds.map(async (paId) => {
        try {
          const pa = await this.get(`/team/productarea/${paId}`);
          if (isRecord(pa)) {
            const avdeling = isRecord(pa.avdeling) ? pa.avdeling : undefined;
            paMap.set(paId, {
              nomAvdelingId: asString(pa.avdelingNomId) ?? undefined,
              avdelingNavn: asString(avdeling?.navn) ?? undefined,
            });
          }
        } catch {
          // produktområde ikke tilgjengelig — fortsett uten avdelingsinfo
        }
      }),
    );

    return teams.map((t) => ({
      ...t,
      ...(t.productAreaId ? (paMap.get(t.productAreaId) ?? {}) : {}),
    }));
  }

  async createEtterlevelseDokumentasjon(body: object): Promise<any> {
    return this.post('/etterlevelsedokumentasjon', body);
  }
}
