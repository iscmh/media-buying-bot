import { withSentryConfig } from '@sentry/nextjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // Allow Next to compile workspace packages on the fly.
    externalDir: true,
    // Polish-31.0.15: @ffmpeg-installer bundling for /api/inngest ONLY.
    //
    // pnpm monorepo layout puts the binary at
    //   <repo>/node_modules/.pnpm/@ffmpeg-installer+linux-x64@*/node_modules/@ffmpeg-installer/linux-x64/ffmpeg
    // which is TWO levels up from apps/web. Next's default tracing root
    // is the app directory (apps/web) — it won't look outside, even with
    // outputFileTracingIncludes, because the glob is resolved from the
    // tracing root. We widen the root to the monorepo so the include
    // glob can reach the pnpm-hoisted @ffmpeg-installer packages.
    //
    // 31.0.14 missed this: the include matched the wrong path and Vercel
    // shipped the function without the binary. Symptom: "ffmpeg binary
    // 'ffmpeg' not found on PATH" — same error even after bundling was
    // "enabled".
    //
    // @ffmpeg-installer/ffmpeg's index.js resolves <osArch>/ffmpeg from
    // its own module path at runtime; both the loader (@ffmpeg-installer/
    // ffmpeg) AND the platform package (@ffmpeg-installer/linux-x64) need
    // to be traced in.
    //
    // Scope kept to /api/inngest/** so the SSR / server-action / other
    // API routes don't pay the ~78MB cost per function.
    outputFileTracingRoot: join(__dirname, '..', '..'),
    outputFileTracingIncludes: {
      '/api/inngest/**/*': [
        '../../node_modules/.pnpm/@ffmpeg-installer+ffmpeg@*/**/*',
        '../../node_modules/.pnpm/@ffmpeg-installer+linux-x64@*/**/*',
      ],
    },
  },
  transpilePackages: ['@mbb/shared', '@mbb/db', '@mbb/jobs', '@mbb/meta-api', '@mbb/ai-providers'],
  eslint: {
    ignoreDuringBuilds: false,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
};

const sentryEnabled = !!process.env.SENTRY_AUTH_TOKEN;

export default sentryEnabled
  ? withSentryConfig(nextConfig, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      silent: true,
      widenClientFileUpload: true,
      hideSourceMaps: true,
      disableLogger: true,
    })
  : nextConfig;
