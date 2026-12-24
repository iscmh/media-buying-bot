/**
 * Polish-31.0.86: reader for meta_connections.scopes_json which now
 * holds either the legacy string[] of granted scopes, or the full
 * debug_token snapshot. Normalize into the richer shape so callers can
 * read it uniformly.
 */

export interface MetaGranularScope {
  scope: string;
  target_ids: string[];
}

export interface MetaScopesSnapshot {
  scopes: string[];
  granular_scopes: MetaGranularScope[];
  token_type: string | null;
  app_id: string | null;
  debug_token_at: string | null;
}

export function readScopesSnapshot(raw: unknown): MetaScopesSnapshot {
  if (Array.isArray(raw)) {
    return {
      scopes: raw.filter((s): s is string => typeof s === 'string'),
      granular_scopes: [],
      token_type: null,
      app_id: null,
      debug_token_at: null,
    };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const scopes = Array.isArray(obj['scopes'])
      ? (obj['scopes'] as unknown[]).filter((s): s is string => typeof s === 'string')
      : [];
    const granularRaw = Array.isArray(obj['granular_scopes'])
      ? (obj['granular_scopes'] as unknown[])
      : [];
    const granular_scopes: MetaGranularScope[] = granularRaw.flatMap((g) => {
      if (!g || typeof g !== 'object') return [];
      const entry = g as Record<string, unknown>;
      const scope = entry['scope'];
      const targets = entry['target_ids'];
      if (typeof scope !== 'string' || !Array.isArray(targets)) return [];
      return [
        {
          scope,
          target_ids: targets.filter((t): t is string => typeof t === 'string'),
        },
      ];
    });
    return {
      scopes,
      granular_scopes,
      token_type: typeof obj['token_type'] === 'string' ? (obj['token_type'] as string) : null,
      app_id: typeof obj['app_id'] === 'string' ? (obj['app_id'] as string) : null,
      debug_token_at:
        typeof obj['debug_token_at'] === 'string' ? (obj['debug_token_at'] as string) : null,
    };
  }
  return {
    scopes: [],
    granular_scopes: [],
    token_type: null,
    app_id: null,
    debug_token_at: null,
  };
}

/**
 * The required scopes any FB-Login-for-Business connection must have
 * to be usable by the ad launcher. ads_read usually tags along with
 * ads_management but is not treated as strictly required here.
 */
export const META_REQUIRED_RUNTIME_SCOPES: readonly string[] = [
  'ads_management',
  'business_management',
];
