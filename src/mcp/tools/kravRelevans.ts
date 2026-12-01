// Speiler hvordan backend (navikt/etterlevelse) avgjør hvilke krav et dokument skal ha:
// KravRepoImpl.findBy med etterlevelseDokumentasjonId (KravRepoImpl.java:55–71).
// Et gjeldende krav er relevant hvis det ikke har relevansFor, eller hvis minst én kode i
// relevansFor ikke står i dokumentets irrelevansFor.
// Backend tar i tillegg med krav som dokumentet allerede har en etterlevelse for. Det gjelder
// bare påbegynte dokumenter, og da brukes etterlevelseDokumentasjonId i stedet for denne regelen.
// Endres regelen i backend, må denne fila endres også.
export function erRelevantKrav(relevansFor: readonly string[], irrelevansFor: readonly string[]): boolean {
  if (relevansFor.length === 0) {
    return true;
  }
  const irrelevant = new Set(irrelevansFor);
  return relevansFor.some((kode) => !irrelevant.has(kode));
}
