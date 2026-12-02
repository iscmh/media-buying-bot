import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';

/**
 * Polish-21.0.11 hotfix: compress Hedra-generated mp4 outputs
 * before Supabase upload so they fit under the operator's 50MB
 * bucket cap. Kling Avatar v2 Standard 30s 720p output is
 * ~60-100MB (unmarked h264 at Hedra's default bitrate), Kling
 * Pro can be materially larger. Character 3 720p is smaller
 * but benefits from the same pass.
 *
 * Encoding profile — matches the operator's spec:
 *   libx264 medium CRF 25 + aac 128kbps + faststart (progressive
 *   streaming). Target output ~3-8 MB for 30s 720p.
 *
 * The helper spawns a system `ffmpeg` binary at $FFMPEG_PATH (or
 * plain `ffmpeg` on PATH). No hard npm dep — deploy environments
 * can install ffmpeg-static, apt-get install ffmpeg, or bring
 * their own. Absent binary is NOT a bug: `compressVideoBuffer`
 * returns `wasCompressed: false` and hands the original buffer
 * back so the upload path keeps working on smaller outputs.
 */

/**
 * TEST-ONLY seam so tests can inject a fake ffmpeg path (e.g.
 * /bin/false to simulate a failing compress, or a shell script
 * to simulate success). Undefined = use $FFMPEG_PATH or the
 * default 'ffmpeg' PATH lookup.
 */
let _ffmpegPathOverride: string | undefined;

/** TEST-ONLY: inject the ffmpeg binary path for the next call. */
export function __setFfmpegPathForTests(path: string | undefined): void {
  _ffmpegPathOverride = path;
}

/**
 * Resolve the ffmpeg binary path with the override → env →
 * `@ffmpeg-installer/ffmpeg` → default fallback chain.
 *
 * Polish-21.0.12 hotfix: `@ffmpeg-installer/ffmpeg` slotted in
 * ahead of the raw PATH lookup so Vercel deployments (where
 * `ffmpeg` is NOT on PATH by default) find the bundled static
 * binary without operator intervention. Job 0a382842 diagnosed
 * Supabase's 50MB cap rejecting an uncompressed Kling upload —
 * root cause was compression never running because the CLI
 * spawn hit ENOENT and fell back to raw upload silently. This
 * chain guarantees a binary when the npm dep is installed.
 *
 * Fallback chain (first non-empty wins):
 *   1. __setFfmpegPathForTests()          test-only injection
 *   2. process.env.FFMPEG_PATH             operator override
 *   3. @ffmpeg-installer/ffmpeg .path      npm-bundled binary
 *   4. 'ffmpeg'                            system PATH lookup
 */
export function resolveFfmpegPath(): string {
  if (_ffmpegPathOverride) return _ffmpegPathOverride;
  const fromEnv = process.env['FFMPEG_PATH'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    // Polish-28.0.4 Commit 64.4: log source so ENOENT is diagnosable.
    console.log(`[resolveFfmpegPath] using FFMPEG_PATH env: ${fromEnv.trim()}`);
    return fromEnv.trim();
  }
  const fromInstaller = tryFfmpegInstallerPath();
  if (fromInstaller) {
    console.log(`[resolveFfmpegPath] using @ffmpeg-installer path: ${fromInstaller}`);
    return fromInstaller;
  }
  console.log(
    `[resolveFfmpegPath] falling back to bare 'ffmpeg' on PATH — likely ENOENT ` +
      `on Vercel serverless. Check next.config.mjs outputFileTracingIncludes.`,
  );
  return 'ffmpeg';
}

/**
 * Polish-21.0.12: probe `@ffmpeg-installer/ffmpeg` at runtime.
 * Wrapped in a soft try/catch so a deploy that intentionally
 * omits the dep still works via the PATH fallback — the module
 * is an OPTIONAL runtime dep, not a hard require.
 *
 * Result is memoized because require() succeeds on subsequent
 * calls anyway but ships one less `try` per compress attempt.
 * Set to `null` after a probe failure so we don't keep retrying.
 */
let _installerPathCached: string | null | undefined;

function tryFfmpegInstallerPath(): string | null {
  if (_installerPathCached !== undefined) return _installerPathCached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@ffmpeg-installer/ffmpeg') as { path?: string };
    if (mod && typeof mod.path === 'string' && mod.path.length > 0) {
      _installerPathCached = mod.path;
      return _installerPathCached;
    }
  } catch {
    // Missing dep is fine — fall through to PATH lookup.
  }
  _installerPathCached = null;
  return null;
}

/** TEST-ONLY: reset the installer-path memoization between tests. */
export function __resetFfmpegInstallerCacheForTests(): void {
  _installerPathCached = undefined;
}

export interface CompressVideoResult {
  buffer: Buffer;
  wasCompressed: boolean;
  originalBytes: number;
  compressedBytes: number;
  /**
   * Polish-21.0.12: wall-clock milliseconds spent inside the
   * compress attempt (ffmpeg spawn + file I/O). Populated on
   * BOTH success + failure paths so the operator's diagnostic
   * dashboard can flag "ffmpeg quietly failing in <100ms" as
   * ENOENT vs "ffmpeg legitimately running 12s per variant".
   */
  compressionMs: number;
  /** Set only when wasCompressed === false. Human-readable reason. */
  error?: string;
}

/**
 * Polish-21.0.11 → Polish-21.0.14: ffmpeg CLI args pinned as an
 * exported constant so a test can regression-pin the exact command
 * shape. Any accidental silent quality change fails the pin.
 *
 * Polish-21.0.14 hotfix — AGGRESSIVE settings after job 8fc23e4d
 * diagnosed only a 5% reduction on Kling Avatar v2 Standard output
 * (78MB → 74MB) with the Polish-21.0.11 medium/CRF-25 preset. Root
 * cause is Vercel Pro's 50MB serverless function request body cap
 * (mis-diagnosed as Supabase bucket size); we need output under
 * 30MB for safe margin against that ceiling.
 *
 * Changes vs Polish-21.0.11:
 *   -preset medium → faster    (~3× faster encode, small quality trade)
 *   -crf 25        → 30        (materially smaller file; still fine
 *                               for 9:16 mobile playback)
 *   -maxrate 1500k             (NEW: hard cap on video bitrate)
 *   -bufsize 3000k             (NEW: 2×maxrate rate-control buffer)
 *   -b:a 128k      → 96k       (voice-only audio doesn't need 128kbps)
 *
 * Expected output for a 30s 720p Kling clip: 4-8 MB (vs 74 MB pre-
 * fix). Falls well under Vercel Pro's 50MB body cap with room for
 * the request envelope.
 *
 * Notes:
 *   -y                       overwrite output (idempotent retries)
 *   -i INPUT                 input filename
 *   -c:v libx264             widely-compatible video codec
 *   -preset faster           encode speed vs size trade
 *   -crf 30                  constant-quality target (aggressive
 *                            but still visually acceptable for
 *                            9:16 mobile UGC playback)
 *   -maxrate 1500k           hard cap on video bitrate
 *   -bufsize 3000k           rate-control buffer (2× maxrate)
 *   -c:a aac -b:a 96k        voice-only audio (dialogue, no music)
 *   -movflags +faststart     progressive mp4 (streams before fully
 *                            downloaded)
 *   OUTPUT                   output filename
 */
export const FFMPEG_COMPRESS_ARGS_TEMPLATE: readonly string[] = [
  '-y',
  '-i',
  '$INPUT',
  '-c:v',
  'libx264',
  '-preset',
  'faster',
  '-crf',
  '30',
  '-maxrate',
  '1500k',
  '-bufsize',
  '3000k',
  '-c:a',
  'aac',
  '-b:a',
  '96k',
  '-movflags',
  '+faststart',
  '$OUTPUT',
];

function buildFfmpegArgs(inputPath: string, outputPath: string): string[] {
  return FFMPEG_COMPRESS_ARGS_TEMPLATE.map((tok) =>
    tok === '$INPUT' ? inputPath : tok === '$OUTPUT' ? outputPath : tok,
  );
}

/**
 * Polish-21.0.11: soft timeout on the ffmpeg subprocess. A 30s
 * 720p compress finishes in <15s on typical hardware; 90s gives
 * a lot of headroom for the operator's Vercel/Inngest workers
 * without letting a runaway process hang the variant.
 */
export const FFMPEG_COMPRESS_TIMEOUT_MS = 90_000;

/**
 * Compress a video buffer to a smaller mp4 suitable for
 * Supabase's 50 MB upload cap. Never throws — a missing binary,
 * spawn error, or ffmpeg non-zero exit falls back to the
 * original buffer with `wasCompressed: false` + an `error`
 * string the caller can log.
 *
 * Buffers are round-tripped via a per-call tmpdir under
 * os.tmpdir() so a shared /tmp doesn't collide across concurrent
 * variants. Tmpdir is cleaned up in a finally block regardless
 * of ffmpeg's exit code.
 */
export async function compressVideoBuffer(input: Buffer): Promise<CompressVideoResult> {
  const originalBytes = input.byteLength;
  const ffmpegPath = resolveFfmpegPath();
  // Polish-21.0.12 hotfix: track wall-clock time so the operator
  // can distinguish "ffmpeg legitimately ran 12s" from "ffmpeg
  // fell through in 3ms because ENOENT" in Inngest metadata.
  const t0 = nowMs();
  let workDir: string | undefined;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'mbb-vc-'));
    const inputPath = join(workDir, 'input.mp4');
    const outputPath = join(workDir, 'output.mp4');
    await writeFile(inputPath, input);

    const args = buildFfmpegArgs(inputPath, outputPath);
    const spawnResult = await runFfmpeg(ffmpegPath, args);
    if (!spawnResult.ok) {
      return {
        buffer: input,
        wasCompressed: false,
        originalBytes,
        compressedBytes: originalBytes,
        compressionMs: nowMs() - t0,
        error: spawnResult.error,
      };
    }
    const compressed = await readFile(outputPath);
    // Defense-in-depth: if ffmpeg somehow produced a LARGER file
    // (weird source codec, super-low-bitrate input), keep the
    // original instead of blowing up the upload.
    if (compressed.byteLength >= input.byteLength) {
      return {
        buffer: input,
        wasCompressed: false,
        originalBytes,
        compressedBytes: originalBytes,
        compressionMs: nowMs() - t0,
        error:
          `ffmpeg output (${compressed.byteLength} bytes) not smaller than input ` +
          `(${input.byteLength} bytes); keeping original`,
      };
    }
    return {
      buffer: compressed,
      wasCompressed: true,
      originalBytes,
      compressedBytes: compressed.byteLength,
      compressionMs: nowMs() - t0,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      buffer: input,
      wasCompressed: false,
      originalBytes,
      compressedBytes: originalBytes,
      compressionMs: nowMs() - t0,
      error: `video compression failed: ${msg}`,
    };
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {
        // Ignore cleanup failure — the OS reaps the tmpdir
        // eventually and we don't want to mask the real error.
      });
    }
  }
}

/**
 * Polish-21.0.12: `Date.now()` seam so tests can pin exact
 * durations without mocking global time. Default is the real
 * monotonic clock via performance.now() when available (avoids
 * NTP jitter mid-compress), otherwise Date.now().
 */
let _nowImpl: () => number = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/** TEST-ONLY: override the monotonic clock. Pass undefined to restore. */
export function __setNowImplForTests(impl: (() => number) | undefined): void {
  _nowImpl =
    impl ??
    (() =>
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
}

function nowMs(): number {
  return _nowImpl();
}

/**
 * Polish-21.0.12: named alias for the compression helper matching
 * the operator's spec-facing name (`compressVideoForStorage`).
 * Preserves `compressVideoBuffer` for existing imports so the
 * rename is non-breaking. Semantics identical.
 */
export const compressVideoForStorage = compressVideoBuffer;

// -----------------------------------------------------------------
// Polish-29.0.56 Commit 165: trim-and-concat for talking-head UGC
// -----------------------------------------------------------------
/**
 * One clip fed into `trimAndConcatVideos`. `trimStart` cuts N
 * seconds off the front of THIS clip, `trimEnd` cuts N seconds off
 * the back. Both default to 0. Used by the polish29 Seedance worker
 * to hide the leading-silence-plus-trailing-silence pauses that
 * ffmpeg concat leaves between every clip on a dumb stream copy.
 *
 * Trim values are in seconds, fractional allowed (matches Omni's
 * /videos/concatenate `trimStart` / `trimEnd` shape).
 */
export interface TrimAndConcatClip {
  buffer: Buffer;
  trimStart?: number;
  trimEnd?: number;
  /**
   * The input clip's known total duration in seconds. When provided
   * alongside `trimEnd`, enables real ffmpeg `-t` duration capping so
   * the trim at the END of the clip is actually applied. Without this,
   * `trimEnd` is silently ignored (legacy behavior — kept for polish29
   * which passes trimEnd without durations).
   *
   * For VidLab 1.5 (vidlab-video-flash) every clip is exactly 10.0s,
   * so callers pass 10 here.
   */
  inputDurationSeconds?: number;
}

export interface TrimAndConcatResult {
  buffer: Buffer;
  wasConcatenated: boolean;
  totalBytes: number;
  concatMs: number;
  error?: string;
}

/**
 * ffmpeg CLI template. Uses per-input `-ss` + `-to` for the trim,
 * then a `concat` filter for the final assembly. Voice-only audio
 * (aac 96k) matches the compress preset — output is playback-ready
 * without an extra compress pass.
 *
 * We could get slightly better quality by encoding at higher CRF,
 * but this is the composite that ships to users AND it needs to
 * fit Vercel's 50MB body cap on read — the same CRF 30 preset the
 * compress helper uses lands us at ~5-8 MB for a 30s composite.
 */
// Polish-31.0.17: 13-clip concat on Vercel took >90s (the previous
// COMPRESS-tier timeout the bug was accidentally applying). libx264
// preset=faster at CRF 30 is still CPU-bound on serverless. 240s
// covers up to the MAX_CLIPS_PER_VARIANT (20) ceiling, well under
// the /api/inngest route's 300s maxDuration.
export const FFMPEG_TRIM_CONCAT_TIMEOUT_MS = 240_000;

function buildTrimConcatArgs(inputs: TrimAndConcatClip[], outputPath: string): string[] {
  const args: string[] = ['-y'];
  const filterParts: string[] = [];
  inputs.forEach((clip, i) => {
    const startArg = clip.trimStart != null && clip.trimStart > 0 ? clip.trimStart : 0;
    const endTrim = clip.trimEnd != null && clip.trimEnd > 0 ? clip.trimEnd : 0;
    if (startArg > 0) {
      args.push('-ss', String(startArg));
    }
    // Apply trimEnd via `-t` (cap output duration) when the caller
    // tells us the source clip's total length. Without inputDurationSeconds
    // we can't know how much to keep, so trimEnd stays a no-op
    // (legacy polish29 behavior preserved).
    if (endTrim > 0 && clip.inputDurationSeconds && clip.inputDurationSeconds > 0) {
      const keep = clip.inputDurationSeconds - startArg - endTrim;
      if (keep > 0) {
        args.push('-t', String(keep));
      }
    }
    args.push('-i', `INPUT_${i}`);
  });
  inputs.forEach((_clip, i) => {
    // Use setpts / asetpts to normalize timestamps after trims so
    // the concat filter joins cleanly instead of stalling on the
    // out-of-order PTS values a per-input -ss leaves behind.
    filterParts.push(`[${i}:v]setpts=PTS-STARTPTS[v${i}];`);
    filterParts.push(`[${i}:a]asetpts=PTS-STARTPTS[a${i}];`);
  });
  const nInputs = inputs.length;
  const streamRefs = Array.from({ length: nInputs }, (_, i) => `[v${i}][a${i}]`).join('');
  filterParts.push(`${streamRefs}concat=n=${nInputs}:v=1:a=1[outv][outa]`);
  args.push('-filter_complex', filterParts.join(''));
  args.push('-map', '[outv]', '-map', '[outa]');
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'faster',
    '-crf',
    '30',
    '-maxrate',
    '1500k',
    '-bufsize',
    '3000k',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-movflags',
    '+faststart',
  );
  args.push(outputPath);
  return args;
}

/**
 * Trim N seconds off each input clip and concatenate the results
 * into one MP4 buffer. Fixed trim offsets (not silence detection)
 * because talking-head clips have deterministic pin-frame beats
 * at each end and detection adds latency + variance without
 * improving output. Same shape Omni's /videos/concatenate takes
 * for the same reason.
 *
 * Never throws — returns the FIRST input buffer with
 * `wasConcatenated: false` on failure so the caller can fall back
 * to a plain concat or single-clip output. `error` carries a
 * human-readable reason.
 */
export async function trimAndConcatVideos(
  clips: readonly TrimAndConcatClip[],
): Promise<TrimAndConcatResult> {
  if (clips.length === 0) {
    return {
      buffer: Buffer.alloc(0),
      wasConcatenated: false,
      totalBytes: 0,
      concatMs: 0,
      error: 'no clips',
    };
  }
  if (clips.length === 1) {
    // Nothing to concat; skip ffmpeg entirely. Trim on a single clip
    // isn't the caller's usual intent — they want the pauses hidden
    // AT JOINS. A one-clip run returns the raw buffer.
    return {
      buffer: clips[0]!.buffer,
      wasConcatenated: false,
      totalBytes: clips[0]!.buffer.byteLength,
      concatMs: 0,
    };
  }
  const t0 = nowMs();
  const ffmpegPath = resolveFfmpegPath();
  let workDir: string | undefined;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'mbb-tc-'));
    const inputPaths: string[] = [];
    for (let i = 0; i < clips.length; i++) {
      const p = join(workDir, `in-${i}.mp4`);
      await writeFile(p, clips[i]!.buffer);
      inputPaths.push(p);
    }
    const outputPath = join(workDir, 'output.mp4');
    const argsTemplate = buildTrimConcatArgs(clips as TrimAndConcatClip[], outputPath);
    const args = argsTemplate.map((tok) => {
      const m = /^INPUT_(\d+)$/.exec(tok);
      return m ? inputPaths[Number(m[1])]! : tok;
    });
    const spawnResult = await runFfmpegWithTimeout(ffmpegPath, args, FFMPEG_TRIM_CONCAT_TIMEOUT_MS);
    if (!spawnResult.ok) {
      return {
        buffer: clips[0]!.buffer,
        wasConcatenated: false,
        totalBytes: clips[0]!.buffer.byteLength,
        concatMs: nowMs() - t0,
        error: spawnResult.error,
      };
    }
    const output = await readFile(outputPath);
    return {
      buffer: output,
      wasConcatenated: true,
      totalBytes: output.byteLength,
      concatMs: nowMs() - t0,
    };
  } catch (err) {
    return {
      buffer: clips[0]!.buffer,
      wasConcatenated: false,
      totalBytes: clips[0]!.buffer.byteLength,
      concatMs: nowMs() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function runFfmpegWithTimeout(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<FfmpegSpawnResult> {
  return runFfmpeg(binary, args, timeoutMs);
}

interface FfmpegSpawnResult {
  ok: boolean;
  error?: string;
  exitCode?: number | null;
  stderr?: string;
}

/**
 * Spawn ffmpeg and resolve when it exits. Rejects only on
 * unrecoverable errors (spawn ENOENT); non-zero exit codes
 * resolve with `ok: false` so the caller can log stderr for the
 * operator without crashing the variant.
 *
 * Extracted so tests can override the spawner via
 * `__setFfmpegSpawnImplForTests`.
 */
function runFfmpeg(
  binary: string,
  args: readonly string[],
  timeoutMs: number = FFMPEG_COMPRESS_TIMEOUT_MS,
): Promise<FfmpegSpawnResult> {
  const impl = _spawnImpl ?? defaultSpawnImpl;
  return impl(binary, args, timeoutMs);
}

type FfmpegSpawnImpl = (
  binary: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<FfmpegSpawnResult>;

let _spawnImpl: FfmpegSpawnImpl | undefined;

/**
 * TEST-ONLY: override the ffmpeg subprocess launcher so tests can
 * simulate success / stderr-noise / ENOENT paths without a real
 * binary. Pass `undefined` to restore the real spawner.
 */
export function __setFfmpegSpawnImplForTests(impl: FfmpegSpawnImpl | undefined): void {
  _spawnImpl = impl;
}

function defaultSpawnImpl(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<FfmpegSpawnResult> {
  return new Promise<FfmpegSpawnResult>((resolve) => {
    let stderr = '';
    let settled = false;
    const finish = (result: FfmpegSpawnResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(binary, [...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finish({ ok: false, error: `ffmpeg spawn threw: ${msg}` });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failure; the process may have already exited.
      }
      finish({
        ok: false,
        error: `ffmpeg timed out after ${timeoutMs}ms`,
        stderr,
      });
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer | string) => {
      // Cap stderr capture at 4KB so a runaway ffmpeg log tail
      // can't blow up the worker's memory.
      if (stderr.length < 4096) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        finish({
          ok: false,
          error:
            `ffmpeg binary '${binary}' not found on PATH. ` +
            `Install ffmpeg or set FFMPEG_PATH to a static binary. ` +
            `Falling back to uncompressed upload.`,
        });
        return;
      }
      finish({ ok: false, error: `ffmpeg spawn error: ${err.message}` });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        finish({ ok: true, exitCode: 0 });
        return;
      }
      finish({
        ok: false,
        exitCode: code,
        error: `ffmpeg exited ${code}: ${stderr.slice(0, 500)}`,
        stderr,
      });
    });
  });
}

// ═══════════════════════════════════════════════════════════════════
// Silence removal (jump-cut editing)
// ═══════════════════════════════════════════════════════════════════
//
// Creator UGC chains 10-second vidlab-video-flash clips internally.
// Each clip ends with an inherent "end of thought" beat — mouth closes,
// brief silence, then the next clip starts with a fresh "start of
// thought." Prompting the SYSTEM can't suppress this (prompt goes to
// the orchestrator, not to each clip's generator).
//
// Fix: post-process the FINAL mp4. Detect silent gaps longer than a
// minimum duration at an energy threshold low enough to catch the
// end-of-clip pauses but high enough to keep natural inter-word
// rhythm intact. Cut those gaps out, re-synced.
//
// Two-pass ffmpeg:
//   Pass 1: silencedetect filter → parse stderr for silence_start/
//           silence_end pairs.
//   Pass 2: build a filter_complex that trim's each NON-silent segment
//           from both video + audio streams, then concat's them all.
//
// Parameters tuned for the end-of-clip pattern (Dec 2026):
//   minSilenceSec = 0.5s — catches dramatic pauses, keeps comma beats
//   thresholdDb   = -30dB — catches soft silences AND inaudible breaths
//                   but not quiet speech

export interface RemoveSilencesClipDetection {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface RemoveSilencesResult {
  buffer: Buffer;
  wasProcessed: boolean;
  /** Summed duration of silence removed, ms. */
  silencesRemovedMs: number;
  /** Number of silent ranges that were cut out. */
  numCuts: number;
  /** Original input duration (if detected), ms. */
  inputDurationMs: number;
  /** Final output duration, ms. */
  outputDurationMs: number;
  /** Wall-clock ms the whole pass took. */
  processingMs: number;
  /** Set when wasProcessed === false. Human-readable reason. */
  error?: string;
  /** For telemetry — the silences we found. */
  detections: RemoveSilencesClipDetection[];
}

/**
 * Detect silent ranges in an mp4 via ffmpeg silencedetect. Returns
 * parsed {startSec, endSec} pairs. Doesn't write any file beyond the
 * input temp — pass 1 only reads.
 *
 * ffmpeg silencedetect log lines look like:
 *   [silencedetect @ 0x7fb] silence_start: 9.234
 *   [silencedetect @ 0x7fb] silence_end: 10.112 | silence_duration: 0.878
 */
async function detectSilences(
  ffmpegPath: string,
  inputPath: string,
  minSilenceSec: number,
  thresholdDb: number,
  timeoutMs: number,
): Promise<{
  silences: RemoveSilencesClipDetection[];
  inputDurationMs: number;
  stderr: string;
  ok: boolean;
  error?: string;
}> {
  return new Promise((resolve) => {
    let stderr = '';
    const silences: RemoveSilencesClipDetection[] = [];
    let currentStart: number | null = null;
    let inputDurationMs = 0;

    const args = [
      '-hide_banner',
      '-nostats',
      '-i',
      inputPath,
      '-af',
      `silencedetect=n=${thresholdDb}dB:d=${minSilenceSec}`,
      '-f',
      'null',
      '-',
    ];

    let child;
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      resolve({
        silences: [],
        inputDurationMs: 0,
        stderr: '',
        ok: false,
        error: `silencedetect spawn threw: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // noop
      }
      resolve({
        silences,
        inputDurationMs,
        stderr,
        ok: false,
        error: `silencedetect timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    // Uncapped stderr capture — silencedetect output grows with duration
    // but each line is ~80 bytes so even a 5min ad fits well under 64KB.
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length > 65536) {
        // Hard cap to prevent memory blowups; parse what we have.
        stderr = stderr.slice(-65536);
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({
        silences: [],
        inputDurationMs: 0,
        stderr,
        ok: false,
        error: `silencedetect spawn error: ${err.message}`,
      });
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      // Parse stderr for silence_start / silence_end pairs + duration.
      const durationRe = /Duration:\s*(\d+):(\d+):([\d.]+)/;

      const durationMatch = durationRe.exec(stderr);
      if (durationMatch) {
        const h = Number(durationMatch[1]);
        const m = Number(durationMatch[2]);
        const s = Number(durationMatch[3]);
        inputDurationMs = Math.round((h * 3600 + m * 60 + s) * 1000);
      }

      // Walk through the stderr lines in order, pairing starts with ends.
      const lines = stderr.split('\n');
      for (const line of lines) {
        const startMatch = /silence_start:\s*([\d.]+)/.exec(line);
        const endMatch = /silence_end:\s*([\d.]+)/.exec(line);
        if (startMatch) {
          currentStart = Number(startMatch[1]);
        } else if (endMatch && currentStart !== null) {
          const endSec = Number(endMatch[1]);
          silences.push({
            startSec: currentStart,
            endSec,
            durationSec: endSec - currentStart,
          });
          currentStart = null;
        }
      }

      if (code === 0 || code === null) {
        resolve({ silences, inputDurationMs, stderr, ok: true });
      } else {
        resolve({
          silences,
          inputDurationMs,
          stderr,
          ok: false,
          error: `silencedetect exited with code ${code}`,
        });
      }
    });
  });
}

/**
 * Build the pass-2 filter_complex that trims each non-silent segment
 * from video+audio and concats them.
 *
 * Segments = time ranges BETWEEN silences:
 *   [0 → silence[0].start],
 *   [silence[0].end → silence[1].start],
 *   ...
 *   [silence[N-1].end → inputDuration]
 *
 * Skips zero-length segments (consecutive silences at the same cursor).
 */
function buildSilenceRemovalFilter(
  silences: RemoveSilencesClipDetection[],
  inputDurationSec: number,
): { filter: string; segmentCount: number } {
  const segments: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.startSec > cursor) {
      segments.push({ start: cursor, end: s.startSec });
    }
    cursor = s.endSec;
  }
  if (inputDurationSec > cursor) {
    segments.push({ start: cursor, end: inputDurationSec });
  }
  // Filter out effectively-zero segments (<50ms) — ffmpeg trim with
  // end<=start produces an empty stream which breaks concat.
  const nonTrivial = segments.filter((s) => s.end - s.start > 0.05);

  const parts: string[] = [];
  for (let i = 0; i < nonTrivial.length; i++) {
    const seg = nonTrivial[i]!;
    parts.push(`[0:v]trim=start=${seg.start}:end=${seg.end},setpts=PTS-STARTPTS[v${i}]`);
    parts.push(`[0:a]atrim=start=${seg.start}:end=${seg.end},asetpts=PTS-STARTPTS[a${i}]`);
  }
  const streamRefs = Array.from({ length: nonTrivial.length }, (_, i) => `[v${i}][a${i}]`).join('');
  parts.push(`${streamRefs}concat=n=${nonTrivial.length}:v=1:a=1[outv][outa]`);
  return { filter: parts.join(';'), segmentCount: nonTrivial.length };
}

/**
 * Pass 2: run ffmpeg with the pre-built filter_complex to produce the
 * silence-removed output file. Uses the same encoding preset as
 * trimAndConcatVideos so the output plays identically.
 */
async function applySilenceRemovalFilter(
  ffmpegPath: string,
  inputPath: string,
  outputPath: string,
  filter: string,
  timeoutMs: number,
): Promise<FfmpegSpawnResult> {
  const args = [
    '-y',
    '-i',
    inputPath,
    '-filter_complex',
    filter,
    '-map',
    '[outv]',
    '-map',
    '[outa]',
    '-c:v',
    'libx264',
    '-preset',
    'faster',
    '-crf',
    '30',
    '-maxrate',
    '1500k',
    '-bufsize',
    '3000k',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-movflags',
    '+faststart',
    outputPath,
  ];
  return runFfmpegWithTimeout(ffmpegPath, args, timeoutMs);
}

export const REMOVE_SILENCES_TIMEOUT_MS = 240_000;

/**
 * Remove silent gaps longer than `minSilenceSec` from an mp4 buffer.
 * Two-pass ffmpeg: silencedetect → filter_complex trim+concat.
 *
 * Returns the ORIGINAL buffer with `wasProcessed: false` on any
 * failure OR when no silences meet the threshold — never throws.
 * Caller should always use `result.buffer` regardless of
 * `wasProcessed`; the field is for telemetry + logging only.
 */
export async function removeSilencesFromMp4(
  input: Buffer,
  opts: {
    minSilenceSec?: number;
    thresholdDb?: number;
    timeoutMs?: number;
  } = {},
): Promise<RemoveSilencesResult> {
  const minSilenceSec = opts.minSilenceSec ?? 0.5;
  const thresholdDb = opts.thresholdDb ?? -30;
  const timeoutMs = opts.timeoutMs ?? REMOVE_SILENCES_TIMEOUT_MS;
  const t0 = nowMs();

  const baseResult: RemoveSilencesResult = {
    buffer: input,
    wasProcessed: false,
    silencesRemovedMs: 0,
    numCuts: 0,
    inputDurationMs: 0,
    outputDurationMs: 0,
    processingMs: 0,
    detections: [],
  };

  if (input.byteLength === 0) {
    return { ...baseResult, error: 'empty input buffer' };
  }

  const ffmpegPath = resolveFfmpegPath();
  let workDir: string | undefined;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'mbb-sr-'));
    const inputPath = join(workDir, 'in.mp4');
    const outputPath = join(workDir, 'out.mp4');
    await writeFile(inputPath, input);

    // Pass 1: silencedetect
    const detect = await detectSilences(
      ffmpegPath,
      inputPath,
      minSilenceSec,
      thresholdDb,
      timeoutMs,
    );
    if (!detect.ok) {
      return {
        ...baseResult,
        processingMs: nowMs() - t0,
        error: detect.error ?? 'silencedetect failed',
      };
    }
    if (detect.silences.length === 0) {
      return {
        ...baseResult,
        inputDurationMs: detect.inputDurationMs,
        outputDurationMs: detect.inputDurationMs,
        processingMs: nowMs() - t0,
      };
    }

    const inputDurationSec = detect.inputDurationMs / 1000;
    const { filter, segmentCount } = buildSilenceRemovalFilter(detect.silences, inputDurationSec);

    // Guard: at least one non-trivial segment must survive. If every
    // segment was too short (<50ms), silences dominate and the output
    // would be empty — bail.
    if (segmentCount === 0) {
      return {
        ...baseResult,
        inputDurationMs: detect.inputDurationMs,
        outputDurationMs: detect.inputDurationMs,
        processingMs: nowMs() - t0,
        error: 'all segments too short after silence removal',
        detections: detect.silences,
      };
    }

    // Pass 2: apply the trim+concat filter
    const spawnResult = await applySilenceRemovalFilter(
      ffmpegPath,
      inputPath,
      outputPath,
      filter,
      timeoutMs,
    );
    if (!spawnResult.ok) {
      return {
        ...baseResult,
        inputDurationMs: detect.inputDurationMs,
        outputDurationMs: detect.inputDurationMs,
        processingMs: nowMs() - t0,
        error: spawnResult.error ?? 'silence-removal filter failed',
        detections: detect.silences,
      };
    }

    const output = await readFile(outputPath);
    const silencesRemovedMs = Math.round(
      detect.silences.reduce((acc, s) => acc + s.durationSec * 1000, 0),
    );
    return {
      buffer: output,
      wasProcessed: true,
      silencesRemovedMs,
      numCuts: detect.silences.length,
      inputDurationMs: detect.inputDurationMs,
      outputDurationMs: detect.inputDurationMs - silencesRemovedMs,
      processingMs: nowMs() - t0,
      detections: detect.silences,
    };
  } catch (err) {
    return {
      ...baseResult,
      processingMs: nowMs() - t0,
      error: `removeSilencesFromMp4 threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {
        // Ignore cleanup failures.
      });
    }
  }
}
