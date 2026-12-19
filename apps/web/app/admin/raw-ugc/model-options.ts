/**
 * Client-safe constants for the admin raw-ugc model picker.
 *
 * Can't live in actions.ts because that file is a 'use server' module —
 * Next.js only allows async-function exports from server-action files,
 * and exporting a plain constant array from one crashes the page at
 * render time (31.0.31 regression: user hit "Something went wrong on
 * this page" on /admin/raw-ugc because UGC_MODEL_OPTIONS was imported
 * from a 'use server' file).
 */

export type UgcModelChoice =
  | 'muse-video-2'
  | 'wan-4-preview'
  | 'vidlab-video-flash'
  | 'creator-ugc'
  | 'veo-3.1-fast'
  | 'gemini-omni-1.1-flash'
  | 'gemini-omni-1.2-flash'
  | 'topview-avatar4'
  | 'topview-avatar4-fast';

export const UGC_MODEL_OPTIONS: Array<{
  value: UgcModelChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'wan-4-preview',
    label: 'Alibaba Wan 4 Preview @ 480p → 1080p upscale (default)',
    description:
      '~$1.44-$2.20 per 60s depending on script length (Wan 480p $0.025/sec + VidLab 1080p upscale $0.01/sec, both billed per actual clip duration). 45s max per clip. Alibaba HappyWan / Black Falcon — no Meta content filter so survey-rewards/affiliate/bizopp scripts pass. Per-clip durations now sized to actual speech content (~0.4s/word + 2s padding) instead of hardcoded 45s — short tail clips cost a fraction of what they used to. Per-clip upscale failures fall back to the original 480p for that one clip.',
  },
  {
    value: 'muse-video-2',
    label: 'Meta Muse Video 2 via VidLab (SOTA quality, Meta filter)',
    description:
      "~$1.89 per 60s ($0.03/sec standard tier × 60s + $0.09 image). 30s max per clip at 720p with native synced audio. Meta's Dec 2026 model — #1 on Arena text-to-video leaderboard. Script embedded in prompt (@Image 1 references persona start-frame). BLOCKS survey-rewards/bizopp scripts via Meta's content filter — use Wan 4 for those. Great for non-bizopp verticals.",
  },
  {
    value: 'topview-avatar4',
    label: 'TopView Avatar 4 (requires paid sk- key, broken on pf_ keys)',
    description:
      '~$1.06 per 60s on Business annual. One-shot 120s talking-head. BLOCKED on free-tier pf_ keys — needs upgrading to the legacy API tier. Prefer Muse Video 2 unless you have an sk- key.',
  },
  {
    value: 'topview-avatar4-fast',
    label: 'TopView Avatar 4 Fast (requires paid sk- key)',
    description:
      '~$0.64 per 60s on Business annual. Same one-shot flow as Avatar 4 but on the cheaper Fast model. Same pf_-key block. Prefer Muse Video 2.',
  },
  {
    value: 'vidlab-video-flash',
    label: 'VidLab 1.5 direct (fallback)',
    description:
      '~$2.96 per 60s ($0.04/sec × 70s + voice-ref + image). Fixed 10s Talking Video clips. Delivery prompting via 80-char `accent` hint + deadpan start-frame image + voice reference clone. Chunked ~22 words/clip + ffmpeg trim-end 1.5s + silence-strip @ 1.2s.',
  },
  {
    value: 'gemini-omni-1.2-flash',
    label: 'Gemini Omni 1.2 Flash (cheapest)',
    description:
      '~$1.14 per 60s. Newest Google model, 15s clips → fewest concat seams. 360p. Dialogue-in-prompt architecture (full delivery directive) — may hit content-policy blocks on edgy scripts.',
  },
  {
    value: 'gemini-omni-1.1-flash',
    label: 'Gemini Omni 1.1 Flash (polish30 model)',
    description:
      '~$2.58 per 60s. 10s clips, 360p. Previously used via useapi.net with errors; retrying via VidLab.',
  },
  {
    value: 'veo-3.1-fast',
    label: 'Veo 3.1 Fast (highest quality, most expensive)',
    description:
      '~$6.00 per 60s @ 720p+audio. Google flagship. 8s clips → most concat seams but best per-clip quality.',
  },
  {
    value: 'creator-ugc',
    label: 'Creator UGC (DISABLED — VidLab paused /v1/system-runs)',
    description:
      'VidLab paused /v1/system-runs 2026-12-03 and re-confirmed paused 2026-12-04. "Systems are coming soon." Pick vidlab-video-flash above until VidLab re-enables.',
  },
];
