// Speiler regelen i backend (navikt/etterlevelse): RisikoscenarioService.validateRelevanteKrav,
// innført i commit bda317e, og KravRepo.findByKravNummerAndAktiveStatus.
// Et krav kan kobles til et risikoscenario bare hvis minst én versjon har status AKTIV og
// taggen «Personvernkonsekvensvurdering». Taggen må matche eksakt (List.contains i backend).
// Backend håndhever regelen. Kopien her gir en tydelig feilmelding før kallet.
// Endres regelen i backend, må denne fila endres også.
export const PVK_TAGG = 'Personvernkonsekvensvurdering';

export interface KravVersjonForPvkRegel {
  status?: unknown;
  tagger?: unknown;
}

export function erPvkKrav(versjoner: readonly KravVersjonForPvkRegel[]): boolean {
  return versjoner.some(
    (versjon) =>
      versjon.status === 'AKTIV' && Array.isArray(versjon.tagger) && versjon.tagger.includes(PVK_TAGG),
  );
}
