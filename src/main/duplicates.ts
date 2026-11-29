import type { DuplicatePair, Series } from '../shared/types';
import { norm, similarity } from './titles';

/** Names this alike are worth a second look; you decide whether they are the same series. */
export const SIMILAR = 0.75;

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'about', 'after', 'manga', 'manhwa', 'manhua', 'novel']);
const words = (s: string) => s.toLowerCase().normalize('NFKD').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w));

const mainNames = (s: Series) => [s.titles.english, s.titles.romaji, s.siteTitle].filter((t): t is string => !!t);
const allNames = (s: Series) => [...mainNames(s), s.titles.native, ...(s.altTitles ?? [])].filter((t): t is string => !!t);

/**
 * Library entries that may be one series: the same cover image, the same entry on a source, or
 * names at least 75% alike (any alternative name matching exactly counts as fully alike).
 * Pairs AniList itself keeps apart, a novel next to a comic, and pairs you dismissed are left out.
 * `coverHash` maps a series id to a hash of its downloaded cover.
 */
export function findDuplicates(series: Series[], coverHash: Map<string, string>, dismissed: Set<string>): DuplicatePair[] {
  // Only entries that share something are compared: a word of a name, an exact name, a cover or an id.
  const buckets = new Map<string, number[]>();
  const put = (key: string, i: number) => {
    const list = buckets.get(key);
    if (!list) buckets.set(key, [i]);
    else if (list[list.length - 1] !== i) list.push(i);
  };
  series.forEach((s, i) => {
    for (const n of allNames(s)) put(`n:${norm(n)}`, i);
    for (const n of mainNames(s)) for (const w of words(n)) put(`w:${w}`, i);
    const h = coverHash.get(s.id);
    if (h) put(`c:${h}`, i);
    if (s.mangaupdatesId) put(`mu:${s.mangaupdatesId}`, i);
    if (s.mangadexId) put(`md:${s.mangadexId}`, i);
  });
  const seen = new Set<string>();
  const out: (DuplicatePair & { rank: number })[] = [];
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > 60) continue; // a word in sixty names says nothing about any two of them
    for (let x = 0; x < list.length; x++) {
      for (let y = x + 1; y < list.length; y++) {
        const a = series[list[x]];
        const b = series[list[y]];
        const key = pairKey(a.id, b.id);
        if (seen.has(key)) continue;
        seen.add(key);
        if (dismissed.has(key)) continue;
        if (a.anilistId && b.anilistId && a.anilistId !== b.anilistId) continue;
        if ((a.format === 'NOVEL') !== (b.format === 'NOVEL')) continue;
        const why: string[] = [];
        let rank = 0;
        const ha = coverHash.get(a.id);
        if (ha && ha === coverHash.get(b.id)) {
          why.push('Same cover');
          rank += 3;
        }
        if (a.anilistId && a.anilistId === b.anilistId) why.push('Same AniList entry');
        if (a.mangaupdatesId && a.mangaupdatesId === b.mangaupdatesId) why.push('Same MangaUpdates entry');
        if (a.mangadexId && a.mangadexId === b.mangadexId) why.push('Same MangaDex entry');
        if (why.length > (rank ? 1 : 0)) rank += 2;
        const exact = new Set(allNames(a).map(norm));
        let alike = allNames(b).some((n) => exact.has(norm(n))) ? 1 : 0;
        if (!alike) for (const p of mainNames(a)) for (const q of mainNames(b)) alike = Math.max(alike, similarity(p, q));
        if (alike >= SIMILAR) {
          why.push(alike >= 0.98 ? 'Same name' : `Names ${Math.round(alike * 100)}% alike`);
          rank += alike;
        }
        const own = new Set(mainNames(a).map(norm));
        const sameName = mainNames(b).some((n) => own.has(norm(n)));
        if (why.length) out.push({ a: a.id, b: b.id, why, rank, ...(sameName ? { sameName } : {}) });
      }
    }
  }
  return out.sort((p, q) => q.rank - p.rank).map(({ rank: _r, ...p }) => p);
}
