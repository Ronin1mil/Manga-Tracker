import { knownNames, type DuplicatePair, type Series } from '../shared/types';
import { norm, plausibleChapters, similarity } from './titles';

/**
 * Whether a pair is certainly one series saved twice, so it can be merged without asking. Any doubt and
 * it waits for you in "Possible duplicates". Certain means all of:
 * - their own names are identical (not just an alternative name);
 * - no source tells them apart: where both have an id on AniList, MangaDex or MangaUpdates, it is the same;
 * - something ties them together beyond the name: the same id on a source, or one of them has no
 *   details at all (just a site's name for it), so the name is all there is to go on;
 * - the chapters fit: a same-named series with far fewer chapters than you read is another series;
 * - neither is in "Dead links".
 */
export function certainDuplicate(p: DuplicatePair, a: Series, b: Series): boolean {
  if (!p.sameName || a.linkDead || b.linkDead) return false;
  const ids = ['anilistId', 'mangadexId', 'mangaupdatesId'] as const;
  if (ids.some((k) => a[k] && b[k] && a[k] !== b[k])) return false;
  const sharedId = ids.some((k) => a[k] && a[k] === b[k]);
  const bare = (s: Series) => !s.anilistId && !s.mangadexId && !s.mangaupdatesId;
  if (!sharedId && !bare(a) && !bare(b)) return false;
  const total = (s: Series) => s.totalChapters ?? s.latestChapter;
  return plausibleChapters(total(a), b.progress) && plausibleChapters(total(b), a.progress);
}

/** Names this alike are worth a second look; you decide whether they are the same series. */
export const SIMILAR = 0.75;

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'about', 'after', 'manga', 'manhwa', 'manhua', 'novel']);
const words = (s: string) => s.toLowerCase().normalize('NFKD').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w));

const mainNames = (s: Series) => [s.titles.english, s.titles.romaji, s.siteTitle].filter((t): t is string => !!t);
const allNames = (s: Series) => [...mainNames(s), s.titles.native, ...(s.altTitles ?? [])].filter((t): t is string => !!t);
/** Names compared for "alike": a series' own names, not the long lists of alternative names (those only count when identical). */
const MAIN_KINDS = new Set(['English', 'Romanized', 'Site name']);

/** Name comparisons already worked out. Names seldom change, so a check after an edit is nearly free. */
const simCache = new Map<string, number>();
function cachedSimilarity(a: string, b: string): number {
  const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  let v = simCache.get(key);
  if (v === undefined) {
    if (simCache.size > 200_000) simCache.clear();
    v = similarity(a, b);
    simCache.set(key, v);
  }
  return v;
}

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
  const namesOf = new Map<string, { all: { name: string; kind: string; n: string }[]; main: { name: string; kind: string; n: string }[] }>();
  const named = (s: Series) => {
    let v = namesOf.get(s.id);
    if (!v) {
      const all = knownNames(s).map((k) => ({ ...k, n: norm(k.name) }));
      v = { all, main: all.filter((k) => MAIN_KINDS.has(k.kind)) };
      namesOf.set(s.id, v);
    }
    return v;
  };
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
        // Which two names are alike, and what kind each is (English, romanized, the site's own name…).
        const na = named(a);
        const nb = named(b);
        let alike = 0;
        let pair: [{ name: string; kind: string }, { name: string; kind: string }] | undefined;
        for (const p of na.all) for (const q of nb.all) if (!pair && p.n && p.n === q.n) [alike, pair] = [1, [p, q]];
        if (!pair) {
          for (const p of na.main) {
            for (const q of nb.main) {
              const sim = cachedSimilarity(p.name, q.name);
              if (sim > alike) [alike, pair] = [sim, [p, q]];
            }
          }
        }
        let names: string | undefined;
        if (alike >= SIMILAR && pair) {
          why.push(alike >= 0.98 ? 'Same name' : `Names ${Math.round(alike * 100)}% alike`);
          names = `${pair[0].kind.toLowerCase()} “${pair[0].name}” ${alike >= 0.98 ? '=' : 'vs'} ${pair[1].kind.toLowerCase()} “${pair[1].name}”`;
          rank += alike;
        }
        const own = new Set(mainNames(a).map(norm));
        const sameName = mainNames(b).some((n) => own.has(norm(n)));
        if (why.length) out.push({ a: a.id, b: b.id, why, rank, ...(names ? { names } : {}), ...(sameName ? { sameName } : {}) });
      }
    }
  }
  return out.sort((p, q) => q.rank - p.rank).map(({ rank: _r, ...p }) => p);
}
