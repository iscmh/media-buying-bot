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
  | 'gemini-omni-1.2-flash'
  | 'topview-avatar4'
  | 'topview-avatar4-fast';

export const UGC_MODEL_OPTIONS: Array<{
  value: UgcModelChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'topview-avatar4',
    label: 'TopView Avatar 4 (NEW — test this first)',
    description:
      '~$1.06 per 60s on Business annual ($0.0176/sec). One-shot 120s talking-head — no chunking, no concat, no trim-end. Persona image + cloned voice + verbatim script in a single API call. Light silence-strip @ 1.2s post-pass. Alternative to VidLab 1.5 after /v1/system-runs got paused.',
  },
  {
    value: 'topview-avatar4-fast',
    label: 'TopView Avatar 4 Fast (cheapest viable)',
    description:
      '~$0.64 per 60s on Business annual ($0.01058/sec). Same one-shot flow as Avatar 4 but on the cheaper Fast model — expect lower lipsync quality. Try this if Avatar 4 quality is overkill.',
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
