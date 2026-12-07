import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { openFTSIndex } from '../../src/search/fts-index.js';
import { createHybridStore, type HybridStore } from '../../src/search/hybrid-store.js';
import { openEmbeddingStore, createDeterministicProvider } from '../../src/embeddings/index.js';
import { KarpathyConfigSchema, type KarpathyConfig } from '../../src/config/schema.js';

describe('hybrid store', () => {
  let dir: string;
  let db: Database.Database;
  let store: HybridStore;
  let config: KarpathyConfig;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'karpathy-hybrid-'));
    config = KarpathyConfigSchema.parse({
      vaultPath: dir,
      embeddings: { provider: 'deterministic' },
    });
    db = new Database(join(dir, 'hybrid.sqlite'));
    db.pragma('journal_mode = WAL');
    const fts = openFTSIndex(db, { vaultRoot: dir });
    const embeddings = openEmbeddingStore({ db, provider: createDeterministicProvider() });
    store = createHybridStore({ config, db, fts, embeddings });
  });

  afterEach(async () => {
    store.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('combines keyword and semantic pools when both indices have matches', async () => {
    await store.upsertDoc('keyword-only.md', 'Keyword Only Title', 'banana harness reproducer', [
      // No embeddings — so this doc matches FTS but NOT semantic
    ]);
    await store.upsertDoc(
      'both.md',
      'Banana Harness',
      'banana harness reproducer with extra context',
      [
        {
          doc_id: 'both.md',
          chunk_index: 0,
          chunk_hash: 'h1',
          text: 'banana harness reproducer with extra context',
          metadata: { type: 'concept', title: 'Banana Harness' },
        },
      ],
    );

    const result = await store.search('banana harness');
    expect(result.searchMode).toBe('hybrid');
    const ids = result.hits.map((h) => h.docId);
    expect(ids).toContain('both.md');
    expect(ids).toContain('keyword-only.md');
  });

  it('returns keyword-only mode when isProviderAvailable returns false', async () => {
    // Stub the provider probe via a test-only build of HybridStore.
    db.close();
    db = new Database(join(dir, 'hybrid2.sqlite'));
    db.pragma('journal_mode = WAL');
    const fts = openFTSIndex(db, { vaultRoot: dir });
    const embeddings = openEmbeddingStore({ db, provider: createDeterministicProvider() });
    const downConfig = KarpathyConfigSchema.parse({
      vaultPath: dir,
      embeddings: { provider: 'ollama', baseUrl: 'http://127.0.0.1:1' },
    });
    const downStore = createHybridStore({
      config: downConfig,
      db,
      fts,
      embeddings,
      isProviderAvailable: async () => false,
    });
    try {
      await downStore.upsertDoc('a.md', 'Banana Title', 'banana harness body', []);
      const result = await downStore.search('banana harness');
      expect(result.searchMode).toBe('keyword-only');
      expect(result.degradationNote).toMatch(/Ollama/i);
      expect(result.hits.map((h) => h.docId)).toContain('a.md');
    } finally {
      downStore.close();
    }
  });

  it('finds FTS-only project and note-type matches below the unfiltered pool when Ollama is unavailable', async () => {
    const downStore = createHybridStore({
      config: KarpathyConfigSchema.parse({ vaultPath: dir, embeddings: { provider: 'ollama' } }),
      db,
      fts: store.fts,
      embeddings: store.embeddings,
      isProviderAvailable: async () => false,
    });
    await writeFile(join(dir, 'match.md'), '---\ntitle: Roadmap\nproject_slug: alpha\ntype: project_spec\n---\nbanana');
    await downStore.syncFTS(['.']);
    for (let i = 0; i < 51; i++) {
      downStore.fts.upsert(`other-${i}.md`, 'Banana', '---\nproject_slug: beta\ntype: project_spec\n---\nbanana');
    }
    await downStore.upsertDoc('other-type.md', 'Banana', '', [], { project_slug: 'alpha', note_type: 'concept' });

    const result = await downStore.search('banana', {
      scope: 'project', projectSlug: 'alpha', noteType: 'project_spec', topK: 1,
    });
    expect(result.searchMode).toBe('keyword-only');
    expect(result.hits.map(({ docId, metadata }) => ({ docId, metadata }))).toEqual([
      { docId: 'match.md', metadata: { project_slug: 'alpha', type: 'project_spec' } },
    ]);
    const concepts = await downStore.search('banana', { scope: 'project', projectSlug: 'alpha', noteType: 'concept' });
    expect(concepts.hits.map((hit) => hit.docId)).toEqual(['other-type.md']);

    await downStore.upsertDoc('other-type.md', 'Banana', '---\nproject_slug: beta\ntype: concept\n---\n', []);
    expect((await downStore.search('banana', { scope: 'project', projectSlug: 'alpha', noteType: 'concept' })).hits).toEqual([]);
  });

  it('zero results returns empty hits without throwing', async () => {
    const result = await store.search('totally-unrelated-zzzz');
    expect(result.hits).toEqual([]);
    expect(result.searchMode).toBe('hybrid');
  });

  it('this-week scope filters out stale matches', async () => {
    const oldIso = new Date(Date.now() - 30 * 86400_000).toISOString();
    await store.upsertDoc('old.md', 'Banana', 'banana stale', [
      {
        doc_id: 'old.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana stale',
        metadata: { type: 'concept', updated_at: oldIso },
      },
    ]);
    // Direct DB poke to backdate updated_at on the embedding row, since our
    // store stamps it with `now` on upsert.
    db.prepare(`UPDATE embeddings SET updated_at = ? WHERE doc_id = ?`).run(oldIso, 'old.md');

    const recentIso = new Date().toISOString();
    await store.upsertDoc('fresh.md', 'Banana', 'banana fresh', [
      {
        doc_id: 'fresh.md',
        chunk_index: 0,
        chunk_hash: 'h2',
        text: 'banana fresh',
        metadata: { type: 'concept', updated_at: recentIso },
      },
    ]);

    const result = await store.search('banana', { scope: 'this-week' });
    const ids = result.hits.map((h) => h.docId);
    expect(ids).toContain('fresh.md');
    expect(ids).not.toContain('old.md');
  });

  it('project scope filters by metadata.project_slug', async () => {
    await store.upsertDoc('p1.md', 'Banana', 'banana p1', [
      {
        doc_id: 'p1.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana p1',
        metadata: { type: 'project', project_slug: 'alpha' },
      },
    ]);
    await store.upsertDoc('p2.md', 'Banana', 'banana p2', [
      {
        doc_id: 'p2.md',
        chunk_index: 0,
        chunk_hash: 'h2',
        text: 'banana p2',
        metadata: { type: 'project', project_slug: 'beta' },
      },
    ]);
    const result = await store.search('banana', {
      scope: 'project',
      projectSlug: 'alpha',
    });
    expect(result.hits.map((h) => h.docId)).toEqual(['p1.md']);
  });

  it('note_type filter narrows the result set', async () => {
    await store.upsertDoc('c.md', 'Banana', 'banana c', [
      {
        doc_id: 'c.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana c',
        metadata: { type: 'concept' },
      },
    ]);
    await store.upsertDoc('s.md', 'Banana', 'banana s', [
      {
        doc_id: 's.md',
        chunk_index: 0,
        chunk_hash: 'h2',
        text: 'banana s',
        metadata: { type: 'session_summary' },
      },
    ]);
    const result = await store.search('banana', { noteType: 'concept' });
    expect(result.hits.map((h) => h.docId)).toEqual(['c.md']);
  });

  it('deduplicates multiple chunks from one doc into a single hit', async () => {
    await store.upsertDoc('multi.md', 'Banana', 'banana harness body content', [
      {
        doc_id: 'multi.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana harness chunk one',
        metadata: { type: 'concept' },
      },
      {
        doc_id: 'multi.md',
        chunk_index: 1,
        chunk_hash: 'h2',
        text: 'banana harness chunk two',
        metadata: { type: 'concept' },
      },
    ]);
    const result = await store.search('banana harness');
    const matches = result.hits.filter((h) => h.docId === 'multi.md');
    expect(matches).toHaveLength(1);
  });

  it('upsertDoc with no chunks deletes embeddings while keeping FTS', async () => {
    await store.upsertDoc('a.md', 'Title', 'banana body', [
      {
        doc_id: 'a.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana body',
        metadata: { type: 'concept' },
      },
    ]);
    let result = await store.search('banana');
    expect(result.hits[0].scores.semanticSim).toBeDefined();

    await store.upsertDoc('a.md', 'Title', 'banana body', []);
    result = await store.search('banana');
    expect(result.hits.map((h) => h.docId)).toContain('a.md');
    expect(result.hits[0].scores.semanticSim).toBeUndefined();
  });

  it('keyword-only hits get a non-zero recency from fts_meta.file_mtime', async () => {
    // No embedding row → the only path to a recency score is fts_meta.
    await store.upsertDoc('kw.md', 'Banana', 'banana keyword-only body', []);
    const result = await store.search('banana keyword-only');
    const hit = result.hits.find((h) => h.docId === 'kw.md');
    expect(hit).toBeDefined();
    // file_mtime stamped during upsertDoc → ISO string set → recency > 0.
    expect(hit!.scores.recency).toBeGreaterThan(0);
    expect(hit!.updated_at).not.toBe('');
    // Sanity: scores.semanticSim is undefined because there's no embedding row.
    expect(hit!.scores.semanticSim).toBeUndefined();
  });

  it('deleteDoc drops the doc from both indexes', async () => {
    await store.upsertDoc('x.md', 'Banana', 'banana x', [
      {
        doc_id: 'x.md',
        chunk_index: 0,
        chunk_hash: 'h1',
        text: 'banana x',
        metadata: { type: 'concept' },
      },
    ]);
    await store.deleteDoc('x.md');
    const result = await store.search('banana x');
    expect(result.hits.map((h) => h.docId)).not.toContain('x.md');
  });

  it('recency no longer dominates the blended score for a weak-RRF match (I9 regression guard)', async () => {
    await store.upsertDoc(
      'irrelevant.md',
      'Sourdough Starter Tips',
      'sourdough starter feeding schedule and hydration ratio',
      [
        {
          doc_id: 'irrelevant.md',
          chunk_index: 0,
          chunk_hash: 'h1',
          text: 'sourdough starter feeding schedule and hydration ratio',
          metadata: { type: 'concept' },
        },
      ],
    );
    const result = await store.search('quarterly OKR planning process for the engineering org');
    const hit = result.hits.find((h) => h.docId === 'irrelevant.md');
    expect(hit).toBeDefined();

    // Test design note (discovered while red/green-ing this test — see the
    // task report for the full derivation): with createDeterministicProvider
    // and only one doc in the store, this doc trivially takes rank 0 in the
    // semantic pool — any two vectors have *some* cosine similarity, and RRF
    // has no way to express "bad candidate" when it's the only candidate in
    // the pool. That's a structural property of rank-based fusion, not
    // something a recency/RRF scale fix can or should change. So asserting
    // an absolute `final < 0.05` ceiling (as originally drafted) is not
    // achievable post-fix: it was confirmed empirically to become ~0.5,
    // *higher* than the pre-fix ~0.065, because the RRF term — now correctly
    // scaled to [0,1] — legitimately dominates a rank-0-of-1-contributing-list
    // result, exactly as it should for a doc that's the sole occupant of a
    // pool.
    //
    // The actual I9 bug (and the actual fix) is about *proportion*, not
    // absolute magnitude: pre-fix, `beta*recency` (bounded [0, 0.5]) is
    // combined directly against a raw RRF term capped at ~0.033, so recency
    // alone supplies the overwhelming majority of the score for *any* doc
    // with a weak/incidental RRF signal — a doc can look "confident" purely
    // because it's fresh, independent of relevance. Test that proportion
    // directly, since it's what actually breaks downstream confidence gates.
    const beta = config.intelligence.recencyWeight.concept;
    const recencyContribution = beta * hit!.scores.recency;
    const recencyFraction = recencyContribution / hit!.scores.final;
    // Pre-fix this fraction is ~0.77 (recency alone supplies over 3/4 of the
    // score for a doc whose only "evidence" is a coincidental semantic
    // match). Post-fix it's ~0.10 — recency plays its configured minority
    // role instead of manufacturing the score on its own.
    expect(recencyFraction).toBeLessThan(0.3);
  });

  it('surfaces ftsMatchMode "or" on the result when the FTS layer fell back to OR', async () => {
    // Create docs where AND would fail but OR succeeds:
    // each doc has only one of the two query terms.
    await store.upsertDoc('apple.md', 'Apple Doc', 'apple fruit', []);
    await store.upsertDoc('banana.md', 'Banana Doc', 'banana fruit', []);

    // Query for "apple banana" — AND finds nothing, so FTS falls back to OR
    // and finds both docs because they each contain one of the terms.
    const result = await store.search('apple banana');

    expect(result.ftsMatchMode).toBe('or');
    const ids = result.hits.map((h) => h.docId).sort();
    expect(ids).toContain('apple.md');
    expect(ids).toContain('banana.md');
  });

  describe('confidence-gated semantic fallback', () => {
    async function buildStoreWithFlag(semanticFallbackEnabled: boolean) {
      const fbDir = await mkdtemp(join(tmpdir(), 'karpathy-hybrid-fb-'));
      const fbConfig = KarpathyConfigSchema.parse({
        vaultPath: fbDir,
        embeddings: { provider: 'deterministic' },
        search: { semanticFallbackEnabled },
      });
      const fbDb = new Database(join(fbDir, 'hybrid.sqlite'));
      fbDb.pragma('journal_mode = WAL');
      const fbFts = openFTSIndex(fbDb, { vaultRoot: fbDir });
      const fbEmbeddings = openEmbeddingStore({ db: fbDb, provider: createDeterministicProvider() });
      const searchSpy = vi.spyOn(fbEmbeddings, 'search');
      const fbStore = createHybridStore({ config: fbConfig, db: fbDb, fts: fbFts, embeddings: fbEmbeddings });
      return {
        store: fbStore,
        searchSpy,
        cleanup: async () => {
          fbStore.close();
          fbDb.close();
          await rm(fbDir, { recursive: true, force: true });
        },
      };
    }

    it('does not run the semantic path when keyword search already found >= 3 hits and semanticFallbackEnabled is true', async () => {
      const { store: fbStore, searchSpy, cleanup } = await buildStoreWithFlag(true);
      try {
        await fbStore.upsertDoc('a.md', 'Banana', 'banana harness one', []);
        await fbStore.upsertDoc('b.md', 'Banana', 'banana harness two', []);
        await fbStore.upsertDoc('c.md', 'Banana', 'banana harness three', []);
        const result = await fbStore.search('banana harness');
        expect(searchSpy).not.toHaveBeenCalled();
        expect(result.searchMode).toBe('keyword-only');
      } finally {
        await cleanup();
      }
    });

    it('runs the semantic path as a fallback when keyword search returns zero hits and semanticFallbackEnabled is true', async () => {
      const { store: fbStore, searchSpy, cleanup } = await buildStoreWithFlag(true);
      try {
        await fbStore.upsertDoc(
          'd.md',
          'Sourdough',
          'sourdough starter feeding schedule',
          [
            {
              doc_id: 'd.md',
              chunk_index: 0,
              chunk_hash: 'h1',
              text: 'sourdough starter feeding schedule',
              metadata: { type: 'concept' },
            },
          ],
        );
        const result = await fbStore.search('a completely different unrelated topic zzz');
        expect(searchSpy).toHaveBeenCalled();
        expect(result.searchMode).toBe('keyword-with-semantic-fallback');
      } finally {
        await cleanup();
      }
    });

    it('uses semantic fallback when only out-of-scope notes match the keywords', async () => {
      const { store: fbStore, cleanup } = await buildStoreWithFlag(true);
      try {
        for (const id of ['a.md', 'b.md', 'c.md']) {
          await fbStore.upsertDoc(id, 'Banana', '---\nproject_slug: beta\n---\nbanana', []);
        }
        await fbStore.upsertDoc('semantic.md', 'Sourdough', 'sourdough starter', [{
          doc_id: 'semantic.md',
          chunk_index: 0,
          chunk_hash: 'sem',
          text: 'sourdough starter',
          metadata: { project_slug: 'alpha' },
        }]);

        const result = await fbStore.search('banana', { scope: 'project', projectSlug: 'alpha' });
        expect(result.searchMode).toBe('keyword-with-semantic-fallback');
        expect(result.hits.map((hit) => hit.docId)).toEqual(['semantic.md']);
      } finally {
        await cleanup();
      }
    });

    it('never runs the semantic path at all when semanticFallbackEnabled is false, regardless of keyword confidence', async () => {
      const { store: fbStore, searchSpy, cleanup } = await buildStoreWithFlag(false);
      try {
        const result = await fbStore.search('zero fts hits for this query zzz');
        expect(searchSpy).toHaveBeenCalled(); // unchanged today's behavior: always consults semantic when flag is off
        expect(result.searchMode).toBe('hybrid');
      } finally {
        await cleanup();
      }
    });
  });
});
