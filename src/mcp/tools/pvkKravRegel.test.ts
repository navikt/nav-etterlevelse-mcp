import { describe, expect, it } from 'vitest';
import { erPvkKrav, PVK_TAGG } from './pvkKravRegel.js';

describe('erPvkKrav', () => {
  it('godtar aktiv versjon med PVK-tagg', () => {
    expect(erPvkKrav([{ status: 'AKTIV', tagger: [PVK_TAGG] }])).toBe(true);
  });

  it('godtar når én av flere versjoner er aktiv med PVK-tagg', () => {
    expect(
      erPvkKrav([
        { status: 'UTGAATT', tagger: [] },
        { status: 'AKTIV', tagger: ['Annet', PVK_TAGG] },
      ]),
    ).toBe(true);
  });

  it('avviser aktiv versjon uten PVK-tagg', () => {
    expect(erPvkKrav([{ status: 'AKTIV', tagger: ['Sikkerhet'] }])).toBe(false);
  });

  it('avviser PVK-tagg på utgått versjon', () => {
    expect(erPvkKrav([{ status: 'UTGAATT', tagger: [PVK_TAGG] }])).toBe(false);
  });

  it('avviser PVK-tagg på versjon under arbeid', () => {
    expect(erPvkKrav([{ status: 'UNDER_ARBEID', tagger: [PVK_TAGG] }])).toBe(false);
  });

  it('avviser tom liste', () => {
    expect(erPvkKrav([])).toBe(false);
  });

  it('krever eksakt tagg', () => {
    expect(erPvkKrav([{ status: 'AKTIV', tagger: ['personvernkonsekvensvurdering'] }])).toBe(false);
    expect(erPvkKrav([{ status: 'AKTIV', tagger: ['Personvernkonsekvensvurdering (utkast)'] }])).toBe(false);
  });

  it('avviser manglende eller ugyldige tagger', () => {
    expect(erPvkKrav([{ status: 'AKTIV' }])).toBe(false);
    expect(erPvkKrav([{ status: 'AKTIV', tagger: null }])).toBe(false);
    expect(erPvkKrav([{ status: 'AKTIV', tagger: PVK_TAGG }])).toBe(false);
  });
});
