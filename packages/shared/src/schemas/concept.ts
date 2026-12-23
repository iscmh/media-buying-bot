import { z } from 'zod';

/**
 * Phase 3a concept upload shape. Two paths:
 *
 *   - static: image + ad copy (headline, primary, optional description)
 *   - ugc:    video + optional original script
 *
 * `fileUrl` is populated by the server action AFTER the file lands in
 * Supabase Storage at /<userId>/concepts/<conceptId>/<filename>.
 *
 * Polish-31.0.82 FIX 9: niche / source platform / offer URL / original
 * CPA / original ROAS / description fields removed from the schema.
 * They were flagged as busywork during the end-to-end test and are no
 * longer accepted by the form, the server action or this schema.
 * Historical DB columns stay (niche_tag etc.) — this just closes the
 * ingest path for new rows.
 *
 * Phase 1's older shape (contentType: 'video' | 'text') is preserved in
 * the DB enum for backwards compatibility but new uploads always use
 * 'static' or 'ugc'.
 */

// Polish-31.0.82 FIX 9: niche + source-platform enums kept exported so
// the admin surfaces that still read historical rows continue to compile;
// new uploads cannot set either.
const NICHE_TAGS = ['mmo', 'sweepstakes', 'crypto', 'nutra', 'finance', 'ecom', 'other'] as const;
export type NicheTag = (typeof NICHE_TAGS)[number];
export const NICHE_TAGS_LIST = NICHE_TAGS;

const SOURCE_PLATFORMS = ['meta', 'tiktok', 'youtube', 'other'] as const;
export type SourcePlatform = (typeof SOURCE_PLATFORMS)[number];
export const SOURCE_PLATFORMS_LIST = SOURCE_PLATFORMS;

export const StaticConceptInputSchema = z.object({
  contentType: z.literal('static'),
  staticHeadline: z.string().min(1, 'Headline is required.').max(200),
  staticPrimaryText: z.string().min(1, 'Primary text is required.').max(2000),
  staticDescription: z.string().max(500).optional(),
});

export const UgcConceptInputSchema = z.object({
  contentType: z.literal('ugc'),
  ugcOriginalScript: z.string().max(4000).optional(),
});

export const ConceptInputSchema = z.discriminatedUnion('contentType', [
  StaticConceptInputSchema,
  UgcConceptInputSchema,
]);

export type ConceptInput = z.infer<typeof ConceptInputSchema>;
export type StaticConceptInput = z.infer<typeof StaticConceptInputSchema>;
export type UgcConceptInput = z.infer<typeof UgcConceptInputSchema>;
