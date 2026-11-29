import { describe, expect, it } from 'vitest';
import { certainDuplicate, findDuplicates, pairKey } from '../src/main/duplicates';
import { displayTitle, knownNames, type Series } from '../src/shared/types';

let n = 0;
const s = (over: Partial<Series> & { name?: string }): Series => {
  const { name, ...rest } = over;
  return {
    id: `s${++n}`, titles: { english: name ?? `Series ${n}` }, status: 'CURRENT', progress: 1, addedAt: 0, updatedAt: 0, dirty: false,
    ...rest,
  } as Series;
};

describe('findDuplicates', () => {
  it('pairs entries with the same name, cover, or source entry', () => {
    const a = s({ name: 'The Example Mage' });
    const b = s({ name: 'Example Mage' });
    const c = s({ name: 'Totally Unrelated', cover: 'c.jpg' });
    const d = s({ name: 'Something Else Entirely', cover: 'd.jpg' });
    const e = s({ name: 'Blue Sword', mangaupdatesId: 7 });
    const f = s({ name: 'Ao no Ken', mangaupdatesId: 7 });
    const pairs = findDuplicates([a, b, c, d, e, f], new Map([[c.id, 'h1'], [d.id, 'h1']]), new Set());
    const keys = pairs.map((p) => pairKey(p.a, p.b));
    expect(keys).toContain(pairKey(a.id, b.id));
    expect(keys).toContain(pairKey(c.id, d.id));
    expect(keys).toContain(pairKey(e.id, f.id));
    expect(pairs.find((p) => pairKey(p.a, p.b) === pairKey(c.id, d.id))!.why).toEqual(['Same cover']);
    expect(pairs).toHaveLength(3);
  });

  it('matches on an alternative name', () => {
    const a = s({ name: 'The Example Mage', altTitles: ['Mugen no Mahoutsukai'] });
    const b = s({ name: 'Mugen no Mahoutsukai' });
    expect(findDuplicates([a, b], new Map(), new Set())[0].why).toContain('Same name');
  });

  it('leaves out pairs AniList keeps apart, novels next to comics, and dismissed pairs', () => {
    const a = s({ name: 'Rising Hero', anilistId: 1 });
    const b = s({ name: 'Rising Hero', anilistId: 2 });
    const c = s({ name: 'Quiet Valley' });
    const d = s({ name: 'Quiet Valley', format: 'NOVEL' });
    const e = s({ name: 'Paper Moon' });
    const f = s({ name: 'Paper Moon' });
    expect(findDuplicates([a, b, c, d, e, f], new Map(), new Set([pairKey(e.id, f.id)]))).toEqual([]);
  });

  it('marks only identical own names as safe to merge without asking', () => {
    const a = s({ name: 'Iron Lantern', progress: 159 });
    const b = s({ name: 'Iron Lantern', progress: 198 });
    expect(findDuplicates([a, b], new Map(), new Set())[0].sameName).toBe(true);
    // An alternative name, or a name that differs by "The", still waits for you.
    const c = s({ name: 'Green Harbor', altTitles: ['Midori no Minato'] });
    const d = s({ name: 'Midori no Minato' });
    const e = s({ name: 'The Glass Tower' });
    const f = s({ name: 'Glass Tower' });
    expect(findDuplicates([c, d, e, f], new Map(), new Set()).every((p) => !p.sameName)).toBe(true);
  });

  it('merges by itself only when nothing is in doubt', () => {
    const certain = (a: Series, b: Series) => certainDuplicate(findDuplicates([a, b], new Map(), new Set())[0], a, b);
    // Same name, one has no details at all: the name is all there is, and it matches.
    expect(certain(s({ name: 'Iron Lantern', anilistId: 5, totalChapters: 200, progress: 150 }), s({ name: 'Iron Lantern', progress: 190 }))).toBe(true);
    // Same name and the same MangaUpdates entry.
    expect(certain(s({ name: 'Iron Lantern', mangaupdatesId: 9 }), s({ name: 'Iron Lantern', mangaupdatesId: 9, mangadexId: 'x' }))).toBe(true);
    // Same name but each matched to a different source with nothing shared: could be two series of that name.
    expect(certain(s({ name: 'Iron Lantern', anilistId: 5 }), s({ name: 'Iron Lantern', mangadexId: 'x' }))).toBe(false);
    // Different MangaUpdates entries.
    expect(certain(s({ name: 'Iron Lantern', mangaupdatesId: 1 }), s({ name: 'Iron Lantern', mangaupdatesId: 2 }))).toBe(false);
    // You read far more than the other one has: another series.
    expect(certain(s({ name: 'Iron Lantern', anilistId: 5, totalChapters: 40 }), s({ name: 'Iron Lantern', progress: 300 }))).toBe(false);
    // A dead link is never merged by itself.
    expect(certain(s({ name: 'Iron Lantern' }), s({ name: 'Iron Lantern', linkDead: true }))).toBe(false);
  });

  it('says which two names were compared, and what kind each is', () => {
    const a = s({ name: 'Is This Knight For Real', siteTitle: 'Is This Knight For Real' });
    const b = s({ name: 'Moon Streamer', siteTitle: 'Is This Ranger For Real' });
    const p = findDuplicates([a, b], new Map(), new Set())[0];
    expect(p.why).toEqual(['Names 80% alike']);
    expect(p.names).toBe('english “Is This Knight For Real” vs site name “Is This Ranger For Real”');
  });

  it('lists every known name once, with its kind, for choosing one', () => {
    const names = knownNames({ titles: { english: 'Dark Butler', romaji: 'Yami no Shitsuji', native: '闇の執事' }, siteTitle: 'dark butler', altTitles: ['The Shadow Steward', 'Dark Butler'] });
    expect(names).toEqual([
      { name: 'Dark Butler', kind: 'English' },
      { name: 'Yami no Shitsuji', kind: 'Romanized' },
      { name: '闇の執事', kind: 'Original' },
      { name: 'The Shadow Steward', kind: 'Also known as' },
    ]);
    expect(displayTitle({ titles: { english: 'Dark Butler' }, preferredTitle: 'The Shadow Steward' })).toBe('The Shadow Steward');
  });

  it('does not pair names that only share a common word', () => {
    expect(findDuplicates([s({ name: 'The Strongest Archer' }), s({ name: 'The Weakest Healer' })], new Map(), new Set())).toEqual([]);
  });
});
