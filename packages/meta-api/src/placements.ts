/**
 * Polish-31.0.93: single source of truth for Meta Graph API v27.0
 * manual-placement values. The user-facing bug that prompted this file:
 *
 *   {
 *     code: 100,
 *     subcode: 1815433,
 *     message: 'facebook_positions contains invalid value "reels"',
 *   }
 *
 * The literal "reels" is valid on `instagram_positions` but on
 * `facebook_positions` it must be "facebook_reels". The pre-0.93 web
 * form (apps/web/app/runs/[id]/launch-config-form.tsx) exposed a shared
 * "reels" chip for both platforms and passed it through to the launcher
 * unchanged, which Meta then rejected.
 *
 * Shape: per-platform maps of user-facing label → Meta v27.0 value.
 *
 * Reference: Graph API /adset Targeting fields, v27.0.
 *   https://developers.facebook.com/docs/marketing-api/reference/ad-campaign-group
 *   (fields: facebook_positions, instagram_positions,
 *   audience_network_positions, messenger_positions)
 *
 * Any mapping change here MUST be mirrored in
 * `apps/web/app/runs/[id]/launch-config-form.tsx` — the launcher
 * and the launch form share these values on the wire and the
 * regression tests enforce round-trip equality.
 */

/** v27.0 valid values for `targeting.facebook_positions`. */
export const FACEBOOK_POSITIONS_V27 = {
  'Facebook Feed': 'feed',
  'Facebook Right Column': 'right_hand_column',
  'Facebook Marketplace': 'marketplace',
  'Facebook Video Feeds': 'video_feeds',
  'Facebook Stories': 'story',
  'Facebook Search': 'search',
  'Facebook In-Stream Video': 'instream_video',
  'Facebook Reels': 'facebook_reels',
  'Facebook Reels Overlay': 'facebook_reels_overlay',
  'Facebook Profile Feed': 'profile_feed',
  'Facebook Groups Feed': 'groups_feed',
} as const satisfies Record<string, string>;

/** v27.0 valid values for `targeting.instagram_positions`. */
export const INSTAGRAM_POSITIONS_V27 = {
  'Instagram Feed': 'stream',
  'Instagram Stories': 'story',
  'Instagram Explore': 'explore',
  'Instagram Explore Home': 'explore_home',
  'Instagram Reels': 'reels',
  'Instagram Profile Feed': 'profile_feed',
  'Instagram Search': 'ig_search',
  'Instagram Profile Reels': 'profile_reels',
} as const satisfies Record<string, string>;

/** v27.0 valid values for `targeting.audience_network_positions`. */
export const AUDIENCE_NETWORK_POSITIONS_V27 = {
  'Audience Network Classic': 'classic',
  'Audience Network Rewarded Video': 'rewarded_video',
} as const satisfies Record<string, string>;

/** v27.0 valid values for `targeting.messenger_positions`. */
export const MESSENGER_POSITIONS_V27 = {
  'Messenger Home': 'messenger_home',
  'Messenger Sponsored Messages': 'sponsored_messages',
  'Messenger Stories': 'story',
} as const satisfies Record<string, string>;

/** Flat allowlist of every v27.0 value we may emit per Meta field. */
export const VALID_FACEBOOK_POSITIONS: readonly string[] = Object.freeze(
  Object.values(FACEBOOK_POSITIONS_V27),
);
export const VALID_INSTAGRAM_POSITIONS: readonly string[] = Object.freeze(
  Object.values(INSTAGRAM_POSITIONS_V27),
);
export const VALID_AUDIENCE_NETWORK_POSITIONS: readonly string[] = Object.freeze(
  Object.values(AUDIENCE_NETWORK_POSITIONS_V27),
);
export const VALID_MESSENGER_POSITIONS: readonly string[] = Object.freeze(
  Object.values(MESSENGER_POSITIONS_V27),
);

/**
 * Assertion helper used inside createAdSet to catch any caller that
 * emits a cross-platform value — specifically the "reels" bug that
 * produced Meta error 100/1815433. Throws a loud Error with a message
 * that names the specific offending value + the correct replacement.
 *
 * Intentional: we throw rather than silently rewrite. A silent rewrite
 * would hide upstream bugs (a form regression, a Telegram command that
 * forgot to map, etc.). The launcher's catch converts this into a
 * launched_ads row with status='launch_failed' + the error message,
 * so the operator sees exactly what went wrong.
 */
export function assertValidPlacementValues(input: {
  facebookPositions?: readonly string[];
  instagramPositions?: readonly string[];
  audienceNetworkPositions?: readonly string[];
  messengerPositions?: readonly string[];
}): void {
  const check = (
    values: readonly string[] | undefined,
    allowlist: readonly string[],
    fieldName: string,
    hints: Record<string, string> = {},
  ): void => {
    if (!values || values.length === 0) return;
    for (const v of values) {
      if (!allowlist.includes(v)) {
        const hint = hints[v];
        const base = `${fieldName} contains invalid value "${v}". Valid values in Meta Graph API v27.0: ${allowlist.join(', ')}.`;
        throw new Error(hint ? `${base} ${hint}` : base);
      }
    }
  };

  check(input.facebookPositions, VALID_FACEBOOK_POSITIONS, 'facebook_positions', {
    // Explicit hint for the exact v31.0.92 → v31.0.93 bug.
    reels: 'Did you mean "facebook_reels"? "reels" is only valid for instagram_positions in v27.0.',
    stream: 'Did you mean "feed"? "stream" is the Instagram-feed value, not the Facebook one.',
  });
  check(input.instagramPositions, VALID_INSTAGRAM_POSITIONS, 'instagram_positions', {
    facebook_reels:
      'Did you mean "reels"? "facebook_reels" is only valid for facebook_positions in v27.0.',
    feed: 'Did you mean "stream"? "feed" is the Facebook-feed value, not the Instagram one.',
  });
  check(
    input.audienceNetworkPositions,
    VALID_AUDIENCE_NETWORK_POSITIONS,
    'audience_network_positions',
  );
  check(input.messengerPositions, VALID_MESSENGER_POSITIONS, 'messenger_positions');
}
