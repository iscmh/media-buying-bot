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
    value: 'vidlab-video-flash',
    label: 'VidLab 1.5 direct (NEW default)',
    description:
      '~$2.96 per 60s with voice-ref (7 × $0.40 clips + $0.07 voice-ref + $0.09 image) — or ~$1.49 without voice-ref ($0.20/clip). Fixed 10s Talking Video clips. Chunked ~22 words/clip + voice reference clone + ffmpeg trim-end 1.5s + silence-strip @ 1.2s. Replaces Creator UGC now that /v1/system-runs is disabled.',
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
  {
    value: 'creator-ugc',
    label: 'Creator UGC (DISABLED — system runs down)',
    description:
      'VidLab disabled /v1/system-runs on 2026-12-03 ("Systems are coming soon"). Pick another option until this comes back.',
  },
];
