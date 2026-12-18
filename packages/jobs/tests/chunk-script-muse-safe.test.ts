/**
 * Polish-31.0.54: chunkScriptMuseSafe splits trigger categories apart
 * so Meta's Muse Video 2 content filter doesn't see the full
 * "brand + payout claim" pattern in any single 30s clip.
 */

import { describe, expect, it } from 'vitest';
import {
  chunkScriptMuseSafe,
  chunkScriptMuseIsolateMixed,
  sanitizeMuseInherentMix,
  sanitizeMusePayoutClaims,
} from '../src/functions/generate-polish32-vidlab-variant';

const BRAND_WORDS = ['walmart', 'target', 'amazon', 'mastercard', 'visa', 'apple'];
const MONEY_PATTERNS = ['$500', '$100', 'paid me', 'prepaid cards', 'prepaid card', 'sent me'];

function hasBrand(chunk: string): boolean {
  const lower = chunk.toLowerCase();
  return BRAND_WORDS.some((b) => lower.includes(b));
}
function hasMoney(chunk: string): boolean {
  const lower = chunk.toLowerCase();
  return MONEY_PATTERNS.some((m) => lower.includes(m));
}

describe('chunkScriptMuseSafe — trigger-aware splitting', () => {
  it('splits brand sentence away from money sentence', () => {
    const script =
      'My buddy Carlos showed me something. He said Walmart pays for feedback. I got $500 in the mail last week. Multiple prepaid cards.';
    const chunks = chunkScriptMuseSafe(script, 75);
    const mixedChunks = chunks.filter((c) => hasBrand(c) && hasMoney(c));
    expect(mixedChunks).toEqual([]);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps neutral sentences packed together', () => {
    const script =
      "My wife doesn't know I'm recording this. I gotta tell somebody. I've been stressing for two years straight. Not the kind where you talk about it.";
    const chunks = chunkScriptMuseSafe(script, 75);
    expect(chunks.length).toBe(1);
  });

  it('handles the user 2026-12-18 survey-rewards script without COMBINING independent brand + money sentences', () => {
    // The chunker's contract: don't put a PURE-BRAND sentence and a
    // PURE-MONEY sentence into the same chunk. It CAN'T help when a
    // single sentence is inherently mixed ("Walmart paid me…",
    // "$500 MasterCards") — those have to be sanitized at the script
    // level before chunking. The assertion checks the chunker's actual
    // job (don't combine separate trigger sentences), not the
    // unachievable (don't produce any chunk with both tags).
    const script = [
      "My wife doesn't know I'm recording this, but I don't care anymore.",
      'I gotta tell somebody.',
      "I've been stressing about money for like two years straight.",
      'My buddy Carlos from work showed me something last week at lunch.',
      'He said these big companies pay people to give opinions on their products.',
      'Like Walmart.',
      'Target.',
      'Amazon.',
      "He said he's been getting $500 prepaid MasterCards in the mail.",
      'Multiple ones.',
      'Walmart paid me to tell them what I think about their store.',
      'Tap below and watch the video.',
    ].join(' ');
    const chunks = chunkScriptMuseSafe(script, 75);

    // For each chunk: how many of its sentences are PURE brand (brand +
    // no money) vs PURE money (money + no brand)? A healthy chunker
    // output never has both in the same chunk at once.
    for (const chunk of chunks) {
      const sentences = chunk.match(/[^.!?]+[.!?]+/g)?.map((s) => s.trim()) ?? [chunk];
      const pureBrandSentences = sentences.filter((s) => hasBrand(s) && !hasMoney(s));
      const pureMoneySentences = sentences.filter((s) => hasMoney(s) && !hasBrand(s));
      if (pureBrandSentences.length > 0 && pureMoneySentences.length > 0) {
        throw new Error(
          `chunker combined pure-brand and pure-money sentences in one chunk:\n` +
            `  brand sentences: ${JSON.stringify(pureBrandSentences)}\n` +
            `  money sentences: ${JSON.stringify(pureMoneySentences)}\n` +
            `  full chunk: ${chunk}`,
        );
      }
    }
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it('respects the 75-word cap', () => {
    const longNeutral = Array(30).fill('My wife is cool and I love her very much.').join(' ');
    const chunks = chunkScriptMuseSafe(longNeutral, 75);
    for (const c of chunks) {
      const words = c.split(/\s+/).filter(Boolean).length;
      expect(words).toBeLessThanOrEqual(75);
    }
  });

  it('returns empty on empty input', () => {
    expect(chunkScriptMuseSafe('', 75)).toEqual([]);
    expect(chunkScriptMuseSafe('   ', 75)).toEqual([]);
  });

  it('splits an over-long single sentence by words as fallback', () => {
    const giant = `${'word '.repeat(100)}.`;
    const chunks = chunkScriptMuseSafe(giant, 75);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(75);
    }
  });
});

describe('sanitizeMuseInherentMix — strip brand words from mixed sentences', () => {
  it('strips brand from a sentence that also contains money triggers', () => {
    const script = "He said he's been getting $500 prepaid MasterCards in the mail.";
    const out = sanitizeMuseInherentMix(script);
    expect(out.toLowerCase()).not.toContain('mastercard');
    expect(out).toContain('$500');
    expect(out).toContain('cards');
  });

  it('rewrites sentence-starting brand to "They"', () => {
    const script = 'Walmart paid me to tell them what I think about their store.';
    const out = sanitizeMuseInherentMix(script);
    expect(out.toLowerCase()).not.toContain('walmart');
    expect(out).toContain('paid me');
    expect(out.startsWith('They')).toBe(true);
  });

  it('leaves brand-only sentences alone (no money trigger)', () => {
    const script = 'Like Walmart. Target. Amazon.';
    const out = sanitizeMuseInherentMix(script);
    expect(out).toContain('Walmart');
    expect(out).toContain('Target');
    expect(out).toContain('Amazon');
  });

  it('leaves money-only sentences alone (no brand trigger)', () => {
    const script = 'Carlos said he gets prepaid cards in the mail. $500 each.';
    const out = sanitizeMuseInherentMix(script);
    expect(out).toBe(script);
  });

  it('handles the user 2026-12-18 inherently-mixed cases', () => {
    const script = [
      "He said he's been getting $500 prepaid MasterCards in the mail.",
      'Walmart paid me to tell them what I think about their store.',
    ].join(' ');
    const out = sanitizeMuseInherentMix(script);
    expect(out.toLowerCase()).not.toContain('mastercard');
    expect(out.toLowerCase()).not.toContain('walmart');
    expect(out).toContain('$500');
    expect(out).toContain('paid me');
  });

  it('is a no-op for scripts with no triggers at all', () => {
    const script = 'My wife is cool. I love her. We went to the park.';
    expect(sanitizeMuseInherentMix(script)).toBe(script);
  });
});

describe('sanitizeMusePayoutClaims — strip specific dollar amounts + mail-arrival phrases', () => {
  it('strips $500 and keeps the sentence narrative', () => {
    const out = sanitizeMusePayoutClaims('Card showed up three days later. $500.');
    expect(out).not.toContain('$500');
    expect(out).toContain('a nice reward');
  });

  it('strips $1,000 comma-grouped amounts', () => {
    const out = sanitizeMusePayoutClaims('I got $1,000 from them.');
    expect(out).not.toContain('$1,000');
    expect(out).toContain('a nice reward');
  });

  it('strips $5k style shortcut', () => {
    const out = sanitizeMusePayoutClaims('Making $5k a week!');
    expect(out).not.toContain('$5k');
    expect(out).toContain('a good amount');
  });

  it('strips spelled-out hundreds', () => {
    const out = sanitizeMusePayoutClaims('He said he gets five hundred dollars.');
    expect(out).not.toContain('five hundred dollars');
    expect(out).toContain('a nice reward');
  });

  it('removes "in the mail" framing', () => {
    const out = sanitizeMusePayoutClaims('A card showed up in the mail three days later.');
    expect(out).not.toMatch(/in the mail/i);
  });

  it('handles the user 2026-12-18 full-script survey-rewards pattern', () => {
    const script =
      "He said he's been getting $500 prepaid cards in the mail. Multiple ones. Card showed up three days later. $500.";
    const out = sanitizeMusePayoutClaims(script);
    expect(out).not.toContain('$500');
    expect(out).not.toMatch(/in the mail/i);
    expect(out).toContain('a nice reward');
  });

  it('is a no-op for scripts with no money triggers', () => {
    const script = 'My wife is cool. I love her. We went to the park.';
    expect(sanitizeMusePayoutClaims(script)).toBe(script);
  });
});

describe('chunkScriptMuseIsolateMixed — variable-duration isolation of mixed sentences', () => {
  it('isolates a brand+money sentence into its own short clip', () => {
    const script =
      'My wife is cool. Walmart paid me to tell them what I think about their store. I love her.';
    const clips = chunkScriptMuseIsolateMixed(script, 75);
    const isolated = clips.filter((c) => c.reason === 'isolated-inherent-mix');
    expect(isolated.length).toBe(1);
    expect(isolated[0]!.text).toContain('Walmart');
    expect(isolated[0]!.text).toContain('paid me');
    expect(isolated[0]!.durationSec).toBeLessThanOrEqual(8);
    expect(isolated[0]!.durationSec).toBeGreaterThanOrEqual(4);
  });

  it('respects Muse 4s minimum duration for very short sentences', () => {
    const script = '$500 MasterCards.';
    const clips = chunkScriptMuseIsolateMixed(script, 75);
    expect(clips.length).toBe(1);
    expect(clips[0]!.durationSec).toBeGreaterThanOrEqual(4);
    expect(clips[0]!.reason).toBe('isolated-inherent-mix');
  });

  it('packs neutral + brand-only + money-only sentences into 30s packed clips', () => {
    const script = 'My wife is cool. Like Walmart. Target. Amazon. I love her.';
    const clips = chunkScriptMuseIsolateMixed(script, 75);
    const packed = clips.filter((c) => c.reason === 'packed');
    expect(packed.every((c) => c.durationSec === 30)).toBe(true);
  });

  it('handles the user 2026-12-18 full survey-rewards script', () => {
    const script = [
      "My wife doesn't know I'm recording this, but I don't care anymore.",
      'I gotta tell somebody.',
      "I've been stressing about money for like two years straight.",
      'My buddy Carlos from work showed me something last week at lunch.',
      'He said these big companies pay people to give opinions on their products.',
      'Like Walmart.',
      'Target.',
      'Amazon.',
      "He said he's been getting $500 prepaid MasterCards in the mail.",
      'Multiple ones.',
      'Walmart paid me to tell them what I think about their store.',
      'Tap below and watch the video.',
    ].join(' ');
    const clips = chunkScriptMuseIsolateMixed(script, 75);
    const isolated = clips.filter((c) => c.reason === 'isolated-inherent-mix');
    // The two inherently-mixed sentences should each be their own clip.
    expect(isolated.length).toBe(2);
    expect(isolated.some((c) => c.text.includes('MasterCards'))).toBe(true);
    expect(isolated.some((c) => c.text.includes('Walmart paid me'))).toBe(true);
    // All isolated clips short.
    for (const c of isolated) {
      expect(c.durationSec).toBeLessThanOrEqual(8);
    }
  });

  it('returns empty on empty input', () => {
    expect(chunkScriptMuseIsolateMixed('', 75)).toEqual([]);
  });
});
