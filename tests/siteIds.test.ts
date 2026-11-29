import { describe, expect, it } from 'vitest';
import { nameSlug, parseChapterUrl } from '../src/main/chapterParser';
import { similarity, titleVariants } from '../src/main/titles';
import { OLD_SITES } from '../src/shared/sites';

describe("sites' own ids in names", () => {
  it('drops the id comix.to puts in front of a name, even one without digits', () => {
    const p = parseChapterUrl('https://comix.to/title/qzrt-glass-tower/10268814-chapter-174')!;
    expect(p.chapter).toBe(174);
    expect(p.titleGuess).toBe('Glass Tower');
    expect(parseChapterUrl('https://comix.to/title/vbnm-north-wind-archer/123-chapter-3')!.titleGuess).toBe('North Wind Archer');
    expect(nameSlug('comix.to', 'qzrt-glass-tower')).toBe('glass-tower');
    // Other sites keep a short first word: it is part of the name there.
    expect(nameSlug('mangahub.io', 'iron-lantern')).toBe('iron-lantern');
  });

  it('gives one slug for every rotating id asurascans puts after a name', () => {
    const slugs = ['4cd21f0a', '9e7b3c11', '2af08d6e', '6b5e19c4'].map(
      (id) => parseChapterUrl(`https://asurascans.com/comics/glass-tower-${id}/chapter/192`)!.slug,
    );
    expect(new Set(slugs)).toEqual(new Set(['glass-tower']));
  });

  it('keeps names whose last word only looks like an id', () => {
    expect(parseChapterUrl('https://mangahub.io/chapter/the-decadent-chapter-5')?.slug).toBe('the-decadent');
    expect(parseChapterUrl('https://mangahub.io/chapter/feedback-chapter-5')?.slug).toBe('feedback');
  });

  it('cleans the id out of a saved name', () => {
    expect(titleVariants('Glass Tower 9e7b3c11', '')[0]).toBe('Glass Tower');
    expect(similarity('Glass Tower', 'The Glass Tower')).toBeGreaterThanOrEqual(0.9);
  });

  it('no longer lists asurascans.com as closed', () => {
    expect(OLD_SITES).not.toContain('asurascans.com');
  });
});
