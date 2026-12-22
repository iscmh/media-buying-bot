/**
 * Client-safe constants for the admin raw-ugc model picker.
 *
 * Can't live in actions.ts because that file is a 'use server' module —
 * Next.js only allows async-function exports from server-action files,
 * and exporting a plain constant array from one crashes the page at
 * render time (31.0.31 regression).
 *
 * Polish-31.0.72 full-refactor: narrowed to the single surviving model
 * (Alibaba Wan 4 Preview @ 480p → 1080p upscale). Every other UGC
 * model backend was pruned along with its worker.
 */

export type UgcModelChoice = 'wan-4-preview';

export const UGC_MODEL_OPTIONS: Array<{
  value: UgcModelChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'wan-4-preview',
    label: 'Alibaba Wan 4 Preview @ 480p → 1080p upscale (default)',
    description:
      '~$1.44-$2.20 per 60s depending on script length (Wan 480p $0.025/sec + VidLab 1080p upscale $0.01/sec, both billed per actual clip duration). 45s max per clip. Alibaba HappyWan / Black Falcon — no Meta content filter so survey-rewards/affiliate/bizopp scripts pass. Per-clip durations sized to actual speech content (~0.4s/word + 2s padding). Per-clip upscale failures fall back to the original 480p for that one clip.',
  },
];
