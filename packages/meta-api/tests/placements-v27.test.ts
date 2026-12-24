/**
 * Polish-31.0.93: regression tests for the Meta Graph API v27.0
 * placement mapping. Prevents a repeat of the paused-launch bug
 * (code 100 / subcode 1815433: `facebook_positions contains invalid
 * value "reels"`) where a cross-platform literal was accepted.
 *
 * Covers:
 *  - Round-trip per-platform value sets equal the @mbb/meta-api
 *    constants and (for the web form arrays) match the user-facing
 *    launch-config-form.tsx lists.
 *  - Negative: `reels` is NEVER in VALID_FACEBOOK_POSITIONS;
 *    `facebook_reels` is NEVER in VALID_INSTAGRAM_POSITIONS.
 *  - Positive: `facebook_reels` IS in VALID_FACEBOOK_POSITIONS;
 *    `reels` IS in VALID_INSTAGRAM_POSITIONS.
 *  - assertValidPlacementValues throws with an actionable hint when
 *    a caller emits `reels` on facebook_positions (the exact bug).
 *  - assertValidPlacementValues passes when the correct values are
 *    supplied for the correct fields.
 *  - Cross-coverage: every user-facing label in FACEBOOK_POSITIONS_V27
 *    maps to a value in VALID_FACEBOOK_POSITIONS, and the same for
 *    the other three platform maps — guards against drift when a
 *    future contributor adds a label without a value.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIENCE_NETWORK_POSITIONS_V27,
  FACEBOOK_POSITIONS_V27,
  INSTAGRAM_POSITIONS_V27,
  MESSENGER_POSITIONS_V27,
  VALID_AUDIENCE_NETWORK_POSITIONS,
  VALID_FACEBOOK_POSITIONS,
  VALID_INSTAGRAM_POSITIONS,
  VALID_MESSENGER_POSITIONS,
  assertValidPlacementValues,
} from '../src/placements';

// Pin the exact v27.0 values per Meta's /adset Targeting reference.
// This is what the server will POST to Meta when the operator picks
// Manual placements. Any divergence here must be a deliberate v28+
// migration.
const EXPECTED_FACEBOOK_POSITIONS = [
  'feed',
  'right_hand_column',
  'marketplace',
  'video_feeds',
  'story',
  'search',
  'instream_video',
  'facebook_reels',
  'facebook_reels_overlay',
  'profile_feed',
  'groups_feed',
];
const EXPECTED_INSTAGRAM_POSITIONS = [
  'stream',
  'story',
  'explore',
  'explore_home',
  'reels',
  'profile_feed',
  'ig_search',
  'profile_reels',
];
const EXPECTED_AUDIENCE_NETWORK_POSITIONS = ['classic', 'rewarded_video'];
const EXPECTED_MESSENGER_POSITIONS = ['messenger_home', 'sponsored_messages', 'story'];

describe('Polish-31.0.93: Meta Graph API v27.0 placement mapping', () => {
  describe('per-platform allowlists match the v27.0 spec', () => {
    it('VALID_FACEBOOK_POSITIONS is the exact v27.0 set', () => {
      expect([...VALID_FACEBOOK_POSITIONS].sort()).toEqual([...EXPECTED_FACEBOOK_POSITIONS].sort());
    });
    it('VALID_INSTAGRAM_POSITIONS is the exact v27.0 set', () => {
      expect([...VALID_INSTAGRAM_POSITIONS].sort()).toEqual(
        [...EXPECTED_INSTAGRAM_POSITIONS].sort(),
      );
    });
    it('VALID_AUDIENCE_NETWORK_POSITIONS is the exact v27.0 set', () => {
      expect([...VALID_AUDIENCE_NETWORK_POSITIONS].sort()).toEqual(
        [...EXPECTED_AUDIENCE_NETWORK_POSITIONS].sort(),
      );
    });
    it('VALID_MESSENGER_POSITIONS is the exact v27.0 set', () => {
      expect([...VALID_MESSENGER_POSITIONS].sort()).toEqual(
        [...EXPECTED_MESSENGER_POSITIONS].sort(),
      );
    });
  });

  describe('cross-platform negative assertions (the exact Polish-31.0.92 bug)', () => {
    it('"reels" is NEVER in VALID_FACEBOOK_POSITIONS', () => {
      expect(VALID_FACEBOOK_POSITIONS).not.toContain('reels');
    });
    it('"facebook_reels" is NEVER in VALID_INSTAGRAM_POSITIONS', () => {
      expect(VALID_INSTAGRAM_POSITIONS).not.toContain('facebook_reels');
    });
    it('"facebook_reels" IS in VALID_FACEBOOK_POSITIONS (the correct Reels value for FB)', () => {
      expect(VALID_FACEBOOK_POSITIONS).toContain('facebook_reels');
    });
    it('"reels" IS in VALID_INSTAGRAM_POSITIONS (the correct Reels value for IG)', () => {
      expect(VALID_INSTAGRAM_POSITIONS).toContain('reels');
    });
    it('"stream" is on IG, not FB (feed is the FB value, stream the IG value)', () => {
      expect(VALID_FACEBOOK_POSITIONS).toContain('feed');
      expect(VALID_FACEBOOK_POSITIONS).not.toContain('stream');
      expect(VALID_INSTAGRAM_POSITIONS).toContain('stream');
      expect(VALID_INSTAGRAM_POSITIONS).not.toContain('feed');
    });
  });

  describe('user-facing label maps have a v27.0 value for every entry', () => {
    it('every FACEBOOK_POSITIONS_V27 label maps to a VALID_FACEBOOK_POSITIONS value', () => {
      for (const v of Object.values(FACEBOOK_POSITIONS_V27)) {
        expect(VALID_FACEBOOK_POSITIONS).toContain(v);
      }
    });
    it('every INSTAGRAM_POSITIONS_V27 label maps to a VALID_INSTAGRAM_POSITIONS value', () => {
      for (const v of Object.values(INSTAGRAM_POSITIONS_V27)) {
        expect(VALID_INSTAGRAM_POSITIONS).toContain(v);
      }
    });
    it('every AUDIENCE_NETWORK_POSITIONS_V27 label maps to a valid value', () => {
      for (const v of Object.values(AUDIENCE_NETWORK_POSITIONS_V27)) {
        expect(VALID_AUDIENCE_NETWORK_POSITIONS).toContain(v);
      }
    });
    it('every MESSENGER_POSITIONS_V27 label maps to a valid value', () => {
      for (const v of Object.values(MESSENGER_POSITIONS_V27)) {
        expect(VALID_MESSENGER_POSITIONS).toContain(v);
      }
    });
  });

  describe('assertValidPlacementValues — fail-closed guard in createAdSet', () => {
    it('passes for correct v27.0 values on their respective fields', () => {
      expect(() =>
        assertValidPlacementValues({
          facebookPositions: ['feed', 'facebook_reels', 'story'],
          instagramPositions: ['stream', 'reels', 'story'],
          audienceNetworkPositions: ['classic'],
          messengerPositions: ['messenger_home'],
        }),
      ).not.toThrow();
    });
    it('throws with an actionable hint when "reels" is on facebook_positions (the exact bug)', () => {
      expect(() => assertValidPlacementValues({ facebookPositions: ['reels'] })).toThrow(
        /facebook_positions contains invalid value "reels".*facebook_reels/s,
      );
    });
    it('throws when "facebook_reels" is on instagram_positions', () => {
      expect(() => assertValidPlacementValues({ instagramPositions: ['facebook_reels'] })).toThrow(
        /instagram_positions contains invalid value "facebook_reels".*reels/s,
      );
    });
    it('throws when "feed" is on instagram_positions (feed is the FB value)', () => {
      expect(() => assertValidPlacementValues({ instagramPositions: ['feed'] })).toThrow(
        /instagram_positions contains invalid value "feed".*stream/s,
      );
    });
    it('throws when "stream" is on facebook_positions (stream is the IG value)', () => {
      expect(() => assertValidPlacementValues({ facebookPositions: ['stream'] })).toThrow(
        /facebook_positions contains invalid value "stream".*feed/s,
      );
    });
    it('passes with no arrays supplied (Advantage+ / no-manual-placement path)', () => {
      expect(() => assertValidPlacementValues({})).not.toThrow();
    });
    it('passes with empty arrays (manual mode, no overrides)', () => {
      expect(() =>
        assertValidPlacementValues({
          facebookPositions: [],
          instagramPositions: [],
          audienceNetworkPositions: [],
          messengerPositions: [],
        }),
      ).not.toThrow();
    });
  });

  describe('round-trip: launch-config-form.tsx arrays match the @mbb/meta-api constants', () => {
    // The web form must emit exactly what the Meta API layer
    // accepts — any drift is caught here before Meta rejects at
    // runtime. We parse the form file as text so the test has no
    // JSX-TS resolver dependency.
    const FORM_PATH = resolve(__dirname, '../../../apps/web/app/runs/[id]/launch-config-form.tsx');
    const FORM_SRC = readFileSync(FORM_PATH, 'utf8');

    function extractArray(name: string): string[] {
      const m = FORM_SRC.match(new RegExp(`const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*;`));
      if (!m) throw new Error(`Could not find ${name} in launch-config-form.tsx`);
      return (m[1] ?? '')
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    }

    it('FB_POSITIONS (web form) equals VALID_FACEBOOK_POSITIONS (meta-api)', () => {
      expect([...extractArray('FB_POSITIONS')].sort()).toEqual(
        [...VALID_FACEBOOK_POSITIONS].sort(),
      );
    });
    it('IG_POSITIONS (web form) equals VALID_INSTAGRAM_POSITIONS (meta-api)', () => {
      expect([...extractArray('IG_POSITIONS')].sort()).toEqual(
        [...VALID_INSTAGRAM_POSITIONS].sort(),
      );
    });
    it('AN_POSITIONS (web form) equals VALID_AUDIENCE_NETWORK_POSITIONS (meta-api)', () => {
      expect([...extractArray('AN_POSITIONS')].sort()).toEqual(
        [...VALID_AUDIENCE_NETWORK_POSITIONS].sort(),
      );
    });
    it('MSGR_POSITIONS (web form) equals VALID_MESSENGER_POSITIONS (meta-api)', () => {
      expect([...extractArray('MSGR_POSITIONS')].sort()).toEqual(
        [...VALID_MESSENGER_POSITIONS].sort(),
      );
    });
    it('FB_POSITIONS (web form) does NOT contain the bare "reels" literal', () => {
      expect(extractArray('FB_POSITIONS')).not.toContain('reels');
    });
    it('IG_POSITIONS (web form) does NOT contain "facebook_reels"', () => {
      expect(extractArray('IG_POSITIONS')).not.toContain('facebook_reels');
    });
  });
});
