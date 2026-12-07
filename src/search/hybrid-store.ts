// HybridStore — single entry-point for vault search.
//
// Composes:
//   - FTSIndex (FTS5/BM25 keyword pool over the entire vault)
//   - EmbeddingStore (cosine similarity pool over ingest-pipeline content)
//   - Reciprocal Rank Fusion to merge them
//   - Recency fusion (`final = α · normalize(rrf) + β · exp(-Δt/30)`) using
//     the existing per-content-type β from `config.intelligence.recencyWeight`.
//     (Issue I9: the raw RRF score is normalized to [0,1] against the
//     theoretical max for the query's pool composition before blending —
//     see the fusion comment in search() for why.)
//
// Degradation: if Ollama (or whichever provider is configured) is unreachable
// when the search() call starts, we skip the semantic pool entirely and return
// `searchMode: 'keyword-only'` with a degradation_note. FTS5 still produces
// results so the call is never an error.

import type Database from 'better-sqlite3';
import type { KarpathyConfig } from '../config/schema.js';
import type {
  EmbeddingStore,
  UpsertInput,
} from '../embeddings/store.js';
import { isOllamaAvailable } from '../embeddings/ollama.js';
import { pickBeta, type ContentType } from '../intelligence/retrieval.js';
import { toFtsNoteMeta, type FTSIndex, type FTSNoteMeta, type SyncStats } from './fts-index.js';
import { rrf } from './rrf.js';

export interface HybridHit {
  docId: string;
  chunkIndex: number;
  text: string;
  metadata: Record<string, unknown>;
  updated_at: string;
  scores: {
    /** 0-indexed BM25 rank in the keyword pool, if matched. */
    keywordRank?: number;
    /** Cosine similarity in the semantic pool, if matched. */
    semanticSim?: number;
    /** RRF score before recency. */
    rrf: number;
    /** `exp(-Δt / 30)` for the chunk's updated_at. */
    recency: number;
    /** Final blended ranking score `α · normalize(rrf) + β · recency` (issue I9). */
    final: number;
  };
  /** FTS5 snippet if keyword matched, else the chunk text. */
  excerpt: string;
}

export interface HybridSearchOptions {
  topK?: number;
  /** Pool size per stage before fusion; widened as needed for filtered searches. */
  poolK?: number;
  filter?: (hit: HybridHit) => boolean;
  scope?: 'vault' | 'this-week' | 'project';
  projectSlug?: string;
  noteType?: string;
  /** Override the per-content-type β fusion weight. */
  betaOverride?: number;
}

export interface HybridSearchResult {
  hits: HybridHit[];
  searchMode: 'hybrid' | 'keyword-only' | 'keyword-with-semantic-fallback';
  degradationNote?: string;
  ftsMatchMode?: 'and' | 'or';
}

export interface HybridStore {
  search(query: string, options?: HybridSearchOptions): Promise<HybridSearchResult>;
  /** Update both indexes for a single doc (called from the ingest pipeline). */
  upsertDoc(
    docId: string,
    title: string,
    body: string,
    chunks: UpsertInput[],
    meta?: FTSNoteMeta,
  ): Promise<void>;
  /** Remove a doc from both indexes. */
  deleteDoc(docId: string): Promise<void>;
  /** Run the FTS5 mtime-based sync over the supplied vault directories. */
  syncFTS(vaultDirs: string[]): Promise<SyncStats>;
  /** Drop the underlying SQLite handle. Closes both stores. */
  close(): void;
  /** Direct access (used by the unified MCP tool's metadata fetch). */
  readonly fts: FTSIndex;
  readonly embeddings: EmbeddingStore;
}

export interface HybridStoreOptions {
  config: KarpathyConfig;
  db: Database.Database;
  fts: FTSIndex;
  embeddings: EmbeddingStore;
  /** Probe override for tests — defaults to `isOllamaAvailable(config.embeddings.baseUrl)`. */
  isProviderAvailable?: () => Promise<boolean>;
}

export function createHybridStore(opts: HybridStoreOptions): HybridStore {
  const { config, fts, embeddings } = opts;
  const isProviderAvailable = opts.isProviderAvailable ?? defaultProviderProbe(config);

  return {
    fts,
    embeddings,

    async search(query, options = {}) {
      const topK = options.topK ?? 10;
      const { scope, projectSlug, noteType, filter } = options;
      const hasScopeFilter = scope === 'project' || scope === 'this-week' || !!noteType;
      const defaultPoolK = options.poolK ?? Math.max(50, topK * 5);
      const poolK = hasScopeFilter || filter ? Math.max(defaultPoolK, topK * 10, 100) : defaultPoolK;
      const nowMs = Date.now();
      const oneWeekAgo = nowMs - 7 * 86400_000;

      function matchesScope(docId: string, project: unknown, type: unknown, mtime: number | undefined): boolean {
        if (scope === 'project' && (!projectSlug || project !== projectSlug)) return false;
        if (scope === 'this-week' && (mtime === undefined || !(mtime >= oneWeekAgo))) return false;
        return !noteType || (typeof type === 'string' ? type : inferTypeFromPath(docId)) === noteType;
      }

      const { hits: ftsHits, matchMode: ftsMatchMode } = fts.query(query, poolK);
      // Lightweight semantic-hit shape — we never need the BLOB vector after
      // the embedding store has scored it, so don't carry it through.
      type SemanticHit = {
        doc_id: string;
        chunk_index: number;
        chunk_hash: string;
        text: string;
        metadata: Record<string, unknown>;
        updated_at: string;
        similarity: number;
      };
      let semanticHits: SemanticHit[] = [];
      let searchMode: 'hybrid' | 'keyword-only' | 'keyword-with-semantic-fallback' = 'hybrid';
      let degradationNote: string | undefined;

      // Confidence gate (spec: semantic-latency-fallback-design.md §4): when
      // the fallback feature is enabled, only consult the semantic pool if
      // keyword search alone looks under-confident — zero hits or fewer
      // than 3. Score-based gating is deliberately deferred until real
      // BM25-score-distribution calibration data exists (see the plan's
      // Task 3 post-plan note), rather than guessing a cutoff. When the
      // flag is off, behavior is byte-for-byte the pre-existing always-on
      // path.
      const useFallback = config.search.semanticFallbackEnabled;
      const ftsMetaForFilters = useFallback && hasScopeFilter && !filter && ftsHits.length >= 3
        ? fts.getMetaByDocIds(ftsHits.map(({ docId }) => docId))
        : undefined;
      let keywordLooksLowConfidence = !!filter || ftsHits.length < 3;
      if (ftsMetaForFilters) {
        let matches = 0;
        for (const { docId } of ftsHits) {
          const meta = ftsMetaForFilters.get(docId);
          if (matchesScope(docId, meta?.project_slug, meta?.note_type, meta?.mtime) && ++matches >= 3) break;
        }
        keywordLooksLowConfidence = matches < 3;
      }
      const shouldConsultSemantic = !useFallback || keywordLooksLowConfidence;
      const isFallbackAttempt = useFallback && keywordLooksLowConfidence;

      // Embedding pool — gated on provider availability (and, when the
      // fallback flag is on, on keyword confidence too).
      const providerUp =
        shouldConsultSemantic && config.embeddings.provider === 'ollama'
          ? await isProviderAvailable()
          : shouldConsultSemantic;

      if (shouldConsultSemantic && providerUp) {
        try {
          const raw = await embeddings.search(query, { topK: poolK });
          semanticHits = raw.map((h) => ({
            doc_id: h.doc_id,
            chunk_index: h.chunk_index,
            chunk_hash: h.chunk_hash,
            text: h.text,
            metadata: h.metadata,
            updated_at: h.updated_at,
            similarity: h.similarity,
          }));
          if (isFallbackAttempt) searchMode = 'keyword-with-semantic-fallback';
        } catch (err) {
          searchMode = 'keyword-only';
          degradationNote = `Semantic search unavailable: ${(err as Error).message}. Returning keyword results only.`;
        }
      } else if (!shouldConsultSemantic) {
        searchMode = 'keyword-only';
      } else {
        searchMode = 'keyword-only';
        degradationNote =
          config.embeddings.provider === 'ollama'
            ? 'Ollama not running — keyword results only. Run `ollama serve` to enable semantic search.'
            : 'Embedding provider unavailable — keyword results only.';
      }

      // ---- Stage 2: Reciprocal Rank Fusion ---------------------------------
      const keywordRanks = new Map<string, number>();
      ftsHits.forEach((h, i) => {
        if (!keywordRanks.has(h.docId)) keywordRanks.set(h.docId, i);
      });
      const semanticRanks = new Map<string, number>();
      // Best chunk per doc wins — sorted by similarity already, so keep the first occurrence.
      semanticHits.forEach((h, i) => {
        if (!semanticRanks.has(h.doc_id)) semanticRanks.set(h.doc_id, i);
      });

      const lists: Array<Array<{ docId: string; rank: number }>> = [];
      lists.push([...keywordRanks].map(([docId, rank]) => ({ docId, rank })));
      if (semanticHits.length > 0) {
        lists.push([...semanticRanks].map(([docId, rank]) => ({ docId, rank })));
      }
      const fused = rrf(lists);

      // Fix for issue I9: raw RRF scores (max ~1/60 per contributing list,
      // so ~0.017-0.033 total) are on a wildly different scale than
      // `recency` (bounded [0, 0.5]) — combining them directly as
      // `alpha*score + beta*recency` lets recency swamp genuine relevance
      // for ANY query, not just irrelevant ones. Normalize by the
      // theoretical max RRF score for this query's actual pool composition
      // (1/60 per list that contributed) so `normalizedScore` is
      // genuinely in [0, 1] and comparable to recency's scale.
      const maxPossibleRrfScore = lists.length / 60;
      const normalizeScore = (raw: number) => (maxPossibleRrfScore > 0 ? raw / maxPossibleRrfScore : 0);

      // ---- Stage 3: Hydrate per-doc metadata + recency fusion --------------
      const ftsByDoc = new Map(ftsHits.map((h) => [h.docId, h]));
      const semanticBestByDoc = new Map<string, SemanticHit>();
      for (const h of semanticHits) {
        const prior = semanticBestByDoc.get(h.doc_id);
        if (!prior || h.similarity > prior.similarity) {
          semanticBestByDoc.set(h.doc_id, h);
        }
      }

      const ftsMetaByDoc = ftsMetaForFilters ?? fts.getMetaByDocIds(
        ftsHits.filter(({ docId }) => !semanticBestByDoc.has(docId)).map(({ docId }) => docId),
      );

      const hits: HybridHit[] = [];
      for (const { docId, score } of fused) {
        const ftsHit = ftsByDoc.get(docId);
        const sem = semanticBestByDoc.get(docId);

        // Skip if the doc has neither — shouldn't happen but defensive.
        if (!ftsHit && !sem) continue;

        const chunkIndex = sem?.chunk_index ?? 0;
        const text = sem?.text ?? '';
        const ftsMeta = sem ? undefined : ftsMetaByDoc.get(docId);
        const metadata: Record<string, unknown> = sem?.metadata ?? {};
        if (ftsMeta?.project_slug !== undefined) metadata.project_slug = ftsMeta.project_slug;
        if (ftsMeta?.note_type !== undefined) metadata.type = ftsMeta.note_type;
        const updatedAt = sem?.updated_at ||
          (typeof metadata.updated_at === 'string' ? metadata.updated_at : '') ||
          (ftsMeta ? new Date(ftsMeta.mtime).toISOString() : '');
        const mtime = ftsMeta?.mtime ?? (scope === 'this-week' ? Date.parse(updatedAt) : undefined);
        if (!matchesScope(docId, metadata.project_slug, metadata.type, mtime)) continue;

        const ct = inferContentType(metadata);
        const beta = pickBeta(config, ct, options.betaOverride);
        const alpha = 1 - beta;
        const recency = recencyScore(updatedAt, nowMs);
        const finalScore = alpha * normalizeScore(score) + beta * recency;

        const hit: HybridHit = {
          docId,
          chunkIndex,
          text,
          metadata,
          updated_at: updatedAt,
          scores: {
            keywordRank: ftsHit ? keywordRanks.get(docId) : undefined,
            semanticSim: sem?.similarity,
            rrf: score,
            recency,
            final: finalScore,
          },
          excerpt: ftsHit?.snippet || (text ? text.slice(0, 320) : ''),
        };

        if (filter && !filter(hit)) continue;

        hits.push(hit);
      }

      hits.sort((a, b) => b.scores.final - a.scores.final);
      const sliced = hits.slice(0, topK);

      const result: HybridSearchResult = { hits: sliced, searchMode };
      if (degradationNote) result.degradationNote = degradationNote;
      if (ftsMatchMode === 'or') result.ftsMatchMode = ftsMatchMode;
      return result;
    },

    async upsertDoc(docId, title, body, chunks, meta) {
      const chunkMeta = chunks[0]?.metadata;
      fts.upsert(docId, title, body, undefined, meta ?? (chunkMeta ? toFtsNoteMeta(chunkMeta) : undefined));
      if (chunks.length === 0) {
        embeddings.deleteDoc(docId);
      } else {
        await embeddings.replaceDoc(docId, chunks);
      }
    },

    async deleteDoc(docId) {
      fts.delete(docId);
      embeddings.deleteDoc(docId);
    },

    async syncFTS(vaultDirs) {
      return fts.sync(vaultDirs);
    },

    close() {
      embeddings.close();
    },
  };
}

/**
 * Infer note type from vault-relative path for keyword-only hits that have no
 * companion embedding row (entity/decision/concept pages are compiler outputs,
 * not embedding-pipeline inputs).
 */
function inferTypeFromPath(docId: string): string | undefined {
  if (docId.includes('/wiki/entities/')) return 'entity';
  if (docId.includes('/wiki/projects/')) return 'project';
  if (docId.includes('/wiki/decisions/')) return 'decision';
  if (docId.includes('/wiki/concepts/')) return 'concept';
  if (docId.includes('/wiki/meetings/')) return 'session_summary';
  if (docId.includes('/_summaries/')) return 'session_summary';
  if (docId.includes('/sources/')) return 'source_summary';
  return undefined;
}

function inferContentType(metadata: Record<string, unknown>): ContentType {
  const t = typeof metadata.type === 'string' ? metadata.type : '';
  if (t === 'session_summary') return 'session';
  if (t === 'source_summary') return 'transcript';
  if (t === 'concept') return 'concept';
  if (t === 'topic') return 'topic';
  if (t === 'project' || t === 'project_spec') return 'project';
  return 'default';
}

function recencyScore(updatedAtIso: string | undefined, nowMs: number): number {
  if (!updatedAtIso) return 0;
  const t = new Date(updatedAtIso).getTime();
  if (Number.isNaN(t)) return 0;
  const days = Math.max(0, (nowMs - t) / 86400_000);
  // Cap at 0.5: notes from the last ~24 days share equal recency so relevance determines rank.
  return Math.min(0.5, Math.exp(-days / 30));
}

function defaultProviderProbe(config: KarpathyConfig): () => Promise<boolean> {
  return async () => {
    if (config.embeddings.provider !== 'ollama') return true;
    return isOllamaAvailable(config.embeddings.baseUrl, config.embeddings.timeoutMs);
  };
}
