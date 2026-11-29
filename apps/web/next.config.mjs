import { withSentryConfig } from '@sentry/nextjs';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // Allow Next to compile workspace packages on the fly.
    externalDir: true,
    // Polish-9.5: outputFileTracingIncludes for prompt .md files was
    // dropped (build-time bundling via build-prompts.mjs replaced it).
    //
    // Polish-31.0.14: RE-ENABLED @ffmpeg-installer bundling for the
    // /api/inngest route only. The linux-x64 binary is ~78MB — fine on
    // Vercel Pro's 250MB cap (we're on Pro now) but would have broken
    // Hobby. This is REQUIRED for the polish32 Vidlab multi-clip worker
    // which does local ffmpeg trim-and-concat on 13+ clip Buffer[] inside
    // a single Inngest step (anything else blows the step-return budget).
    //
    // Scoping the include to /api/inngest/** keeps the other serverless
    // routes (actions, API, SSR pages) under their own 250MB cap without
    // the ffmpeg weight. Inngest's handler runs ALL workers on the same
    // route so every job gets access to the binary.
    outputFileTracingIncludes: {
      '/api/inngest/**/*': ['./node_modules/@ffmpeg-installer/**/*'],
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
