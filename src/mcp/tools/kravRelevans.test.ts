import { describe, expect, it } from 'vitest';
import { erRelevantKrav } from './kravRelevans.js';

// Regelen speiler KravRepoImpl.findBy i navikt/etterlevelse (KravRepoImpl.java:55–71).
describe('erRelevantKrav', () => {
  it('godtar krav uten relevansFor uansett irrelevansFor', () => {
    expect(erRelevantKrav([], [])).toBe(true);
    expect(erRelevantKrav([], ['PERSONOPPLYSNINGER', 'OKONOMISYSTEM'])).toBe(true);
  });

  it('godtar krav når ingen egenskaper er irrelevante', () => {
    expect(erRelevantKrav(['PERSONOPPLYSNINGER'], [])).toBe(true);
  });

  it('avviser krav når eneste relevansFor er irrelevant', () => {
    expect(erRelevantKrav(['OKONOMISYSTEM'], ['OKONOMISYSTEM'])).toBe(false);
  });

  it('godtar krav når minst én relevansFor ikke er irrelevant', () => {
    expect(erRelevantKrav(['VEDTAKSBEHANDLING', 'PERSONOPPLYSNINGER'], ['VEDTAKSBEHANDLING'])).toBe(true);
  });

  it('avviser krav når alle relevansFor er irrelevante', () => {
    expect(
      erRelevantKrav(['VEDTAKSBEHANDLING', 'PERSONOPPLYSNINGER'], ['PERSONOPPLYSNINGER', 'VEDTAKSBEHANDLING']),
    ).toBe(false);
  });

  it('krever eksakt kode', () => {
    expect(erRelevantKrav(['PERSONOPPLYSNINGER'], ['personopplysninger'])).toBe(true);
  });
});
