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
  | 'vidlab-video-flash'
  | 'creator-ugc'
  | 'veo-3.1-fast'
  | 'gemini-omni-1.1-flash'
  | 'gemini-omni-1.2-flash';

export const UGC_MODEL_OPTIONS: Array<{
  value: UgcModelChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'creator-ugc',
    label: 'Creator UGC (default — best quality prompting)',
    description:
      '~$1.50 per 60s. Full buildCreatorUgcPrompt + buildCreatorUgcBrief delivery directives (anti-sigh, deadpan, scene control) via /v1/system-runs. VidLab briefly disabled this 2026-12-03 — retry; if still down you\'ll see "Systems are coming soon" and we fall back to direct.',
  },
  {
    value: 'vidlab-video-flash',
    label: 'VidLab 1.5 direct (fallback if Creator UGC is down)',
    description:
      '~$2.96 per 60s with voice-ref. Fixed 10s Talking Video clips. Only takes `text` (verbatim script) — NO prompt field for delivery directives, so quality control is limited to start-frame image + voice reference. Use when Creator UGC is disabled.',
  },
  {
    value: 'gemini-omni-1.2-flash',
    label: 'Gemini Omni 1.2 Flash (cheapest)',
    description:
      '~$1.14 per 60s. Newest Google model, 15s clips → fewest concat seams. 360p. Dialogue-in-prompt architecture — may hit content-policy blocks on edgy scripts.',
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
];
