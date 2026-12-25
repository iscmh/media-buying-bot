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
    // Polish-31.0.16: @ffmpeg-installer bundling for /api/inngest.
    //
    // Three pieces required for this to work on Vercel + pnpm monorepo:
    //
    // 1. serverComponentsExternalPackages — tells Next's webpack to
    //    leave `@ffmpeg-installer/ffmpeg` as a RUNTIME require instead
    //    of trying to bundle it (webpack can't inline native binaries;
    //    without this the function build "succeeds" but the require
    //    resolves to a broken/stripped stub).
    //
    // 2. outputFileTracingRoot — widen the trace root to the monorepo.
    //    Without this, Next's tracer only looks inside apps/web and
    //    misses pnpm's hoisted packages at the repo root.
    //
    // 3. outputFileTracingIncludes — explicitly ship the pnpm-store
    //    directories for BOTH the wrapper package (@ffmpeg-installer/
    //    ffmpeg) AND the platform binary package (@ffmpeg-installer/
    //    linux-x64 — an optionalDependency pnpm resolves separately).
    //    Glob version-wildcards so a lockfile bump doesn't break.
    //
    // 31.0.14 only did piece 3 with the wrong path. 31.0.15 fixed the
    // path but missed piece 1 — Next's webpack was still mangling the
    // require. 31.0.16 completes the set AND adds @ffmpeg-installer as
    // a direct apps/web dep so the symlink at
    //   apps/web/node_modules/@ffmpeg-installer/ffmpeg
    // exists and Next's module resolver can find it the normal way.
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
    serverComponentsExternalPackages: ['@ffmpeg-installer/ffmpeg'],
  },
  transpilePackages: ['@mbb/shared', '@mbb/db', '@mbb/jobs', '@mbb/meta-api', '@mbb/ai-providers'],
  async redirects() {
    return [
      { source: '/privacy', destination: '/legal/privacy', permanent: true },
      { source: '/terms', destination: '/legal/tos', permanent: true },
    ];
  },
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
      // Polish-31.0.55: don't fail the whole Vercel build when Sentry's
      // API is 5xx'ing. Hit 504 "Downstream timeout" on 31.0.54 during
      // the post-build `sentry-cli releases finalize` step and lost the
      // deploy over an outage that had nothing to do with our code.
      errorHandler: (err) => {
        console.warn('[sentry build] non-fatal error (deploy continues):', err?.message ?? err);
      },
    })
  : nextConfig;
