import { describe, expect, it } from 'vitest';
import { nameSlug, parseChapterUrl } from '../src/main/chapterParser';
import { similarity, titleVariants } from '../src/main/titles';
import { OLD_SITES } from '../src/shared/sites';

describe("sites' own ids in names", () => {
  it('drops the id comix.to puts in front of a name, even one without digits', () => {
    const p = parseChapterUrl('https://comix.to/title/ymmr-infinite-mage/10268814-chapter-174')!;
    expect(p.chapter).toBe(174);
    expect(p.titleGuess).toBe('Infinite Mage');
    expect(parseChapterUrl('https://comix.to/title/eqzx-star-player-supporter/123-chapter-3')!.titleGuess).toBe('Star Player Supporter');
    expect(nameSlug('comix.to', 'ymmr-infinite-mage')).toBe('infinite-mage');
    // Other sites keep a short first word: it is part of the name there.
    expect(nameSlug('mangahub.io', 'solo-leveling')).toBe('solo-leveling');
  });

  it('gives one slug for every rotating id asurascans puts after a name', () => {
    const slugs = ['3ebcc5a9', '1bb35e56', '11fe7da3', '7de80a82'].map(
      (id) => parseChapterUrl(`https://asurascans.com/comics/infinite-mage-${id}/chapter/192`)!.slug,
    );
    expect(new Set(slugs)).toEqual(new Set(['infinite-mage']));
  });

  it('keeps names whose last word only looks like an id', () => {
    expect(parseChapterUrl('https://mangahub.io/chapter/the-decadent-chapter-5')?.slug).toBe('the-decadent');
    expect(parseChapterUrl('https://mangahub.io/chapter/feedback-chapter-5')?.slug).toBe('feedback');
  });

  it('cleans the id out of a saved name', () => {
    expect(titleVariants('Infinite Mage 1bb35e56', '')[0]).toBe('Infinite Mage');
    expect(similarity('Infinite Mage', 'The Infinite Mage')).toBeGreaterThanOrEqual(0.9);
  });

  it('no longer lists asurascans.com as closed', () => {
    expect(OLD_SITES).not.toContain('asurascans.com');
  });
});
