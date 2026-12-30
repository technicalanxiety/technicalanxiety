---
title: "How Loom Works"
date: 2026-12-14
tags: [AI, Architecture, Memory]
description: "How Loom works under the hood, read from the code: capture, extraction, recall and ranking, and the five ways it forgets. Every claim traces to a file or ADR."
image: "../../assets/img/loom-technical.jpg"
---

The whole system in one line: **capture** writes an immutable episode and returns; in the background, Loom cuts each episode into searchable passages while a **worker** turns episodes into entities, facts and procedures; **recall** compiles a ranked context package per query; **forgetting** happens through supersession, tiering with salience decay and archival, a nightly consolidation and pruning cycle, and explicit forget requests.

---

## 1. Architecture

> **The short version:** saving a memory is fast because Loom only files the raw record and walks away. A separate worker reads it later and works out what it means. Asking Loom something never waits on that worker.

Four containers (`docker-compose.yml`): `postgres` (pgvector/pg17), `loom-engine`, `loom-dashboard`, `caddy`. Ollama runs natively on the host by default, because Docker on macOS cannot reach Metal (ADR-002 amendment); a containerized `ollama` service is opt-in through the `with-docker-ollama` profile for Linux/CUDA hosts. The engine holds two separate Postgres connection pools (`db/pool.rs`) so offline work can never starve the serving path.

![Loom architecture. Live capture (MCP clients, the Claude Code SessionEnd hook and the GitHub webhook), batch writers (the seed CLI and vendor export parsers) and the dashboard all reach the engine through a Caddy reverse proxy. Inside the engine, an online pipeline serves loom_learn, loom_think, loom_recall and loom_forget on its own connection pool, and offline workers run extraction and scheduled jobs on another. Both pipelines read and write PostgreSQL with pgvector, the only store, and both call local models in Ollama, which runs natively on the host.](../../assets/img/loom/01-architecture.png)

The models are configuration, chosen by measurement rather than reputation (ADR-009, 2026-12 amendment). A bake-off on eight real episodes picked `gemma4:26b` for extraction: it passed all eight, where `qwen2.5:14b` passed three. Passing meant finishing, not being right, so a later round labelled the facts by hand. Letting the model reason before it answers cut wrong facts from 40% to 16%, and took an episode from under half a minute to two to three and a half. `gemma4:26b` is the default in the repo; `qwen3.8:27b` is on trial, with about twice the correct facts on the same episodes at roughly a third of the speed. Classification uses the quantization-aware `gemma4:e4b-it-qat` on every query (ADR-014), and embeddings use `nomic-embed-text`. Context sizes are set so the three defaults stay loaded at once on the reference machine, an Apple M6 Mac mini with 32 GB of unified memory (`ollama/`). Consolidation, the fact check and the supersession judge all use the configured extraction model.

---

## 2. The data model

> **The short version:** the episode is the receipt. Facts are what was read off the receipt, and the same fact read off five receipts is one fact with five receipts behind it. Summaries are notes about the facts. You can always walk back from a note to the receipt.

Four memory types live in their own tables, each split into **canonical** columns (truth, never recomputed) and **derived serving state** in a companion `*_state` table (embedding, tier, salience, access counts) that can be rebuilt. Rows are soft-deleted with `deleted_at`. The one exception is passages: exact slices of an episode, at most 1,600 characters each, kept in `loom_episode_passages` so the original words can be searched (ADR-017). They can be rebuilt from the episode at any time, and forgetting the episode deletes them outright.

![Loom data model. Episodes, the receipt, sit across the top; passages, facts, entities and procedures each point back to the episodes they came from. Passages are exact slices of an episode. Entities are the subject or object of facts, and summaries point back to the facts they cite. Authority runs from episodes, to facts, to summaries, to procedures.](../../assets/img/loom/02-data-model.png)

Authority runs **Episodes > Facts > Summaries > Procedures**, enforced by structure: facts carry `source_episodes UUID[] NOT NULL`, summaries carry `source_facts UUID[] NOT NULL`, so every derived claim points back to what produced it. Episodes are immutable with one exception: `loom_forget` keeps the row as a tombstone and blanks every column that held the original words (section 8.5).

The hierarchy governs storage and audit: nothing derived can exist without what it came from, and any claim can be walked back to its episode. It only partly governs what a model receives. The best verbatim passages get the first claim on a package's budget (section 6), so original words usually travel with what was derived from them. An admitted summary still stands in for its source facts without listing them, so the model cannot trace that summary back.

**Identity rules** (migration 022, `db/facts.rs`):

- There is exactly one *current* row per `(namespace, subject, predicate, object)`, enforced by the partial unique index `idx_facts_current_triple`. When a later episode restates a current fact, its episode is appended to that fact's `source_episodes` (and evidence upgrades to `explicit` if the new statement is explicit). Restating a fact is corroboration: it raises the fact's provenance score and refreshes it (section 8.2).
- An entity is identified by its name, case-insensitively, within a namespace (ADR-015, migration 028): a unique index on `(namespace, lower(name))` among live entities. Type is an attribute, not identity. Before this, the same name typed differently was a different entity, and "Claude" alone was split into a person, a service and a technology with their facts divided between them.
- Entity types are pinned by CHECK constraint to ten values: person, organization, project, service, technology, pattern, environment, document, metric, decision. The entity keeps the type it was created with; later mentions typed differently resolve to it.

Fact `evidence_status` and the authority score ranking assigns it (`rank.rs`):

| evidence_status | authority |
|---|---|
| user_asserted | 1.0 |
| observed | 0.8 |
| promoted | 0.7 |
| extracted | 0.6 |
| inferred | 0.4 |
| deprecated | 0.2 |
| superseded | 0.1 |

---

## 3. Capture: how a memory gets in

> **The short version:** every memory comes in through a labeled door, and the label decides how much Loom trusts it later. Loom sets the label itself, so a client cannot claim more trust than it earned, and no door accepts a model's retelling of what was said.

There are exactly three doors (ADR-004, `015_ingestion_mode.sql`). There is no door for LLM-reconstructed content: the CHECK constraint has no value for it.

| Mode | Writer | Provenance coefficient at ranking |
|---|---|---|
| `live_mcp_capture` | MCP clients, Claude Code SessionEnd hook, GitHub webhook | 1.0 |
| `user_authored_seed` | `cli/loom-seed.py` on your markdown, dated from its frontmatter `date:` | 0.8 |
| `vendor_import` | `bootstrap/*_parser.py` on vendor exports | 0.6 |

The MCP handler **overwrites** whatever mode a client claims with `live_mcp_capture` and strips parser metadata (`api/mcp.rs`). A client cannot launder content into a higher-trust mode. The REST `/api/learn` path requires the mode explicitly. Vendor imports must carry `parser_version` and `parser_source_schema`; other modes must not (CHECK constraint).

![Capture sequence. The client sends content, source, namespace and an optional timestamp to the loom_learn handler. The handler forces the mode to live capture, drops parser fields, rejects empty input and hashes the content, then looks the hash up in PostgreSQL. If the same words are already stored it returns the existing episode as a duplicate; otherwise it inserts the episode and returns it as queued. The episode worker claims pending episodes later, polling every five seconds.](../../assets/img/loom/03-capture.png)

**The verbatim invariant (ADR-005).** `content` must be something actually said or written: a transcript, an export excerpt, or prose you authored for seeding. The ADR is explicit that this is **trust-based and not enforceable at runtime**, because LLM-generated text is not reliably detectable. Enforcement lives in the shipped client templates (`templates/`) and in the Claude Code SessionEnd hook (`templates/loom-capture.py`), which reads raw JSONL from disk with no model in the loop. It keeps your prompts and Claude's reply text word for word and drops tool traffic, thinking, injected system text and Claude Code's own compaction summaries, which are model reconstructions. What remains is cut at message boundaries into episodes of at most 7,500 characters, so a long session fits the embedding and extraction windows instead of failing as one oversized episode. A per-session state file means a resumed session posts only what is new.

**Seeded documents keep their own dates.** `loom-seed.py` sends a frontmatter `date:` as `occurred_at`, so recency ranking treats years-old writing as old. A document without frontmatter is dated at ingest; an unparseable date stops the run and names the file. `--dry-run` lists what would be sent.

---

## 4. What is in a capture

> **The short version:** a capture is the exact words, a fingerprint, a timestamp, where it came from, and which door it came through. Nothing interpretive is stored at capture time.

One row in `loom_episodes`:

| Group | Column | What it holds |
|---|---|---|
| Canonical | `content` | Raw verbatim text |
| | `content_hash` | SHA-256, dedup key within a namespace |
| | `source`, `source_id`, `source_event_id` | Which system, and its own event id (idempotency key) |
| | `occurred_at` / `ingested_at` | When it happened vs when Loom got it |
| | `namespace` | Isolation boundary |
| | `participants`, `metadata` | Who was involved; free-form source detail |
| Provenance | `ingestion_mode` | One of the three doors |
| | `parser_version`, `parser_source_schema` | Vendor imports only |
| Lineage | `extraction_model`, `classification_model`, `extraction_metrics` | Which models processed it, and how it went |
| Derived | `embedding` (768-dim), `tags` | Recomputable |
| Lifecycle | `processing_status`, `processing_attempts`, `processing_last_attempt`, `processing_last_error` | Worker state machine |
| Deletion | `deleted_at`, `deletion_reason` | Tombstone after a forget request (section 8.5) |

---

## 5. Inside Loom: the offline side

> **The short version:** the worker reads each new receipt, decides who and what it mentions, matches those to things it already knows (refusing to guess when unsure), and writes down the relationships the text supports. If it reads the same relationship again, it adds a receipt instead of writing a second copy, and the fact counts as freshly used.

### 5a. Episode worker and retry state machine

The worker (`worker/processor.rs`) polls every 5 seconds and claims one episode for each free slot, four slots by default. Episodes never attempted go first, oldest event first, because supersession needs history replayed in the order it happened. Each claim is atomic (`pending → processing`) so two workers never process the same row. Failures back off exponentially so a deterministically bad episode stops consuming LLM time (ADR-007).

A claimed run is capped at 45 minutes (`CLAIM_DEADLINE`), and once a minute the worker releases any `processing` row whose claim is older than 60 minutes through the same retry rule, so a crash or restart mid-flight cannot strand an episode. Each model call is bounded too. A timeout fails the attempt rather than retrying the call: 300 s, configurable for extraction with `EXTRACTION_TIMEOUT_SECS`. An output cap fails a runaway generation by name (`OutputTruncated`) instead of waiting it out: 20,480 tokens for extraction, whose reasoning counts toward it, and 4,096 for everything else (ADR-009, ADR-011).

![Episode processing states. A new episode starts pending. The worker claims it into processing, adding one attempt. Success moves it to completed. A failure sends it back to pending after a wait of thirty seconds times two to the number of attempts. The fifth failure moves it to failed with no more retries, and an operator can requeue a failed episode from the dashboard. A claim abandoned by a crash or restart is released after sixty minutes by the same rule.](../../assets/img/loom/04-episode-states.png)

### 5b. Extraction

![Extraction steps for one episode. The worker embeds the episode, extracts entities with a model that reasons first and is told who the owner is, and embeds any entities still missing a vector. Each entity is resolved against what is already known: a match by exact name, alias or close embedding links the episode to it, and no safe match creates a new entity, logging a conflict when the top two candidates are too close to call. The worker then extracts facts, drops any whose subject or object is not an entity from the episode, and has a model check each remaining fact against the episode text. Supported facts are inserted or corroborated, a model judges which older facts they make untrue, serving state and embeddings are set, procedure candidates are flagged, and the episode is marked completed.](../../assets/img/loom/05-extraction.png)

Key behaviors:

- **Name first, then fragmentation over collision** (`resolve.rs`). Exact and alias matches ignore type, so an exact name is never split by how extraction typed it. The semantic pass stays within one type, because names that are only similar are where type tells things apart ("Claude Desktop" the service against "Claude Desktop template" the document). There the 0.92 threshold is deliberately high, ambiguous matches go to a review queue instead of picking a winner, and two names emitted by the same episode are never merged, because the extractor names each entity of an episode once. Two nodes for one thing can be merged later; two things merged into one corrupt every fact on both sides.
- **The conflict queue merges for real** (`db/entity_merge.rs`). Choosing Merge on the dashboard calls the SQL function `loom_merge_entities`, the only merge implementation, which migration 028 also used to fold existing same-name entities together. It folds the duplicate into the target in one transaction: current facts are repointed or folded into an identical target fact, would-be self-loops are deleted, historical facts move too, the target inherits source episodes and the merged names as aliases, citing summaries are invalidated, and the duplicate is soft-deleted with `merged_into` recorded. Skip leaves the conflict open. Unreviewed conflicts auto-resolve as separate entities after 60 days.
- **Procedures earn promotion** (`procedures.rs`). Start at confidence 0.3, +0.15 per new observation (`last_observed` updated each time). Promoted at confidence ≥ 0.8 with ≥ 3 observations. Hot-tier eligible only with ≥ 3 distinct source episodes and ≥ 7 days since first seen.
- **Predicates are open.** The extractor writes its own predicate, as specific as the text: `extracts_facts_with`, not `uses` (ADR-019). There is no registry to map onto. A fixed vocabulary flattened what the text said, and three generic verbs made up 59% of all current facts. A statement with no clear object is skipped rather than padded, and a limit in the text stays in the predicate.
- **Every fact is checked before it is stored** (`fact_check.rs`, ADR-020). A second call gives the model the episode and the new facts. For each one it copies the closest passage, then answers supported or unsupported, and only an explicit "unsupported" drops a fact. On a labelled sample it caught about three quarters of the wrong facts and lost about 1% of the correct ones. Rejected facts are listed on the episode for review.
- **Extraction knows who "I" is** (ADR-022). A namespace can name its owner. In chats that label the person's lines only `Human:` or `User:`, that name goes into the prompts for entities, facts and the fact check. Without it, the owner's work was credited to whoever the chat happened to name. In a test of 21 chats, three runs each, wrong facts stored fell from 26 to 5 and good ones rose from 652 to 744 (ADR-023).
- **The schema is the grammar.** Extraction output is constrained by a JSON Schema derived from the Rust types (`response_format: json_schema`, ADR-011). The grammar forbids any key the schema omits, so the schema must cover every key the prompt's example shows. One missing key made models repeat aliases until they ran out of tokens. Calls that should answer directly, such as classification and synthesis, also send `reasoning_effort: "none"`; without it, a thinking model spends its whole output budget reasoning and returns no JSON. Extraction is the exception: it reasons first, under a larger cap and at the sampling its model's authors recommend.
- **Entity and fact embedding failures never fail an episode.** If one of those calls fails, the rest are left for the backfill job.
- **Old facts keep their old form until re-extracted.** Re-extracting a namespace soft-deletes its procedures, summaries and unpinned facts, then puts every episode back in the queue. Episode text and entities are kept.

### 5c. Scheduler

Six jobs in `worker/scheduler.rs`, all cancellable. The daily and weekly jobs run at clock times in the engine's timezone (`TZ`). Every five minutes each one checks whether its latest scheduled time is newer than its last start in `loom_scheduler_runs`, so a restart neither delays a job by a day nor runs it twice, and downtime that spans a scheduled time is caught up once.

| Job | When | What it does |
|---|---|---|
| Hot-tier snapshot | Daily, 01:30 | Writes hot entities, facts and procedures per namespace to `loom_snapshots` |
| Consolidation cycle | Daily, per namespace at `consolidation_schedule` (default 02:00) | Synthesis, then pruning (sections 8.3 and 8.4) |
| Tier management | Daily, 03:00 | Salience decay, promotion, demotion, archival (section 8.2) |
| Entity health check | Weekly, Sunday 04:00 | Logs likely duplicate entity pairs by embedding similarity for review |
| Embedding backfill | At startup, then every 15 min | Embeds every live entity, fact and completed episode missing an embedding, in every namespace |
| Passage building | At startup, then every minute | Cuts episodes that have no passages into verbatim slices and embeds them |

Passage building runs apart from extraction, so a new memory's own words are searchable within about a minute, even if extraction is slow or fails.

---

## 6. Recall: what happens on `loom_think`

> **The short version:** `loom_think` asks a small model "what kind of question is this?", searches your original words along with the stores that kind of question needs, scores everything the same way, and packs the best of it into a fixed-size bundle in the format the asking tool reads best. The closest original passages get first claim on the space. If a note covers several facts, the note goes in and the facts step aside, but only if the note actually fits. Whatever gets used counts as used: it scores fresher next time and resists being archived. Every decision is logged.

Nine stages in `handle_loom_think` (`api/mcp.rs`), all on the online pool.

![Recall pipeline for loom_think. A small local model classifies the query's intent on every call, with a keyword fallback when the model call fails. Passage search, FactLookup, summary lookup and procedure lookup run for every class, and debug and architecture add GraphNeighborhood; all run in parallel. Results are weighted by memory type for the task class, ranked on relevance, recency, stability and provenance, and compiled within a token budget where the six best passages are offered space first and an admitted summary replaces the facts it cites. The package is formatted for the target model, and the call is recorded in the audit trace while selected items are reinforced.](../../assets/img/loom/06-recall.png)

**Classification** (`llm/classification.rs`, ADR-014). Every query goes to `CLASSIFICATION_MODEL` through a JSON Schema whose class field is an enum of the five task classes. The prompt asks the model to judge intent rather than vocabulary. Entries are sorted by confidence; the runner-up becomes a secondary class when the gap is under 0.3; a primary confidence under 0.1 yields chat at 0.0. If the model call fails or its output cannot be parsed, a keyword fallback runs: whole-word and phrase matching with strong (1.0) and weak (0.5) signals, a chat prior of 0.25, and the same gap rule. The audit log records the model as `keyword_fallback` when that path ran. Classification can no longer fail a `loom_think` call.

Class to profile mapping (`retrieve.rs`, `profiles_for_class`). Passage search, summary lookup and procedure lookup run for every class in addition to these and do not take a profile slot.

| Task class | Profiles |
|---|---|
| debug | GraphNeighborhood, FactLookup |
| architecture | FactLookup, GraphNeighborhood |
| compliance | FactLookup |
| writing | FactLookup |
| chat | FactLookup |

**Passage search** (`execute_passage_search`, ADR-017) is how the original words reach a package. It takes the 30 nearest passages by embedding and the 30 best full-text matches, which catch exact identifiers that embeddings blur, merges the two lists by reciprocal rank and keeps 12. In a 25-question test, the answer's own words appeared in 21 packages, up from 8 before passages. Queries and stored text are embedded with the task prefixes `nomic-embed-text` was trained on, `search_query:` and `search_document:`.

Procedure lookup returns only promoted procedures (`evidence_status = 'promoted'`, confidence ≥ 0.8, ≥ 3 observations), ordered by similarity to the query. Compliance gives procedures a weight of 0.0, so they are excluded there by the weight matrix. Archived facts are skipped by FactLookup but still reachable through GraphNeighborhood when the query names one of their entities, by current name or by alias.

**How passages, summaries and facts share the budget** (`compile.rs`, `select_within_budget`). The six best-ranked passages are offered the budget first; without that, facts derived from an episode took every slot ahead of its text. Everything else is then admitted greedily in score order. When a summary is admitted, any already-admitted facts it cites are evicted with reason `covered_by_summary` and their tokens go back to the budget; later facts it cites are skipped. Candidates that did not fit get another pass at the freed space. A summary that does not fit takes nothing with it, so its facts compete on their own.

A structured package (`compile.rs`). Summaries render inside `<knowledge>` as a fact whose predicate is `summary` and whose object is the summary text, with no list of the facts it replaced; procedures render in `<patterns>`:

```xml
<loom model="..." tokens="..." namespace="..." task="architecture">
  <identity>...</identity>
  <project>...</project>
  <knowledge>
    <fact subject="Loom" predicate="uses" object="PostgreSQL" evidence="extracted"
          observed="..." source="..." sole_source="true"/>
    <fact subject="Loom" predicate="summary" object="summary text..." evidence="extracted" .../>
  </knowledge>
  <passages>
    <passage episode="..." seq="2" date="2026-11-03" source="claude-desktop" mode="live_mcp_capture">verbatim text</passage>
  </passages>
  <patterns>...</patterns>
</loom>
```

`sole_source="true"` marks a fact whose only backing is seed content: your written claim, not yet corroborated by a live capture.

### `loom_recall` is different

No classification, no ranking, no compilation. It resolves each name case-insensitively within the namespace, trying entity names first and then aliases, so a name retired by a merge still works. If several entities share an alias, it returns all of them. It returns their current facts (`valid_until IS NULL`), or the full history including superseded facts with `include_historical: true`. Each fact comes back with its id, `subject` and `object` entity names (resolved in one query, including soft-deleted entities so history stays readable), and `source_episodes`, which is how a client finds what to pass to `loom_forget`. Forgotten facts never come back through either mode.

---

## 7. The ranking math

> **The short version:** every candidate gets one score. Closeness to the question counts most; freshness, stability and how well the item is backed up make up the rest. The kind of question decides which stores matter: a debugging question leans on what happened, an architecture question on what is known.

Memory-type weights by task class (`weight.rs`). These multiply the raw similarity before ranking. Passages carry the episodic weight.

| Class | Episodic | Semantic / graph | Procedural | Summary |
|---|---|---|---|---|
| debug | 1.0 | 0.7 | 0.8 | 0.5 |
| architecture | 0.5 | 1.0 | 0.3 | 0.8 |
| compliance | 1.0 | 0.8 | **0.0 (excluded)** | 0.3 |
| writing | 0.3 | 1.0 | 0.6 | 0.9 |
| chat | 0.4 | 1.0 | 0.3 | 0.7 |

Four-dimension score (`rank.rs`):

`final = relevance × 0.40 + recency × 0.25 + stability × 0.20 + provenance × 0.15`

| Dimension | How it is computed |
|---|---|
| Relevance | Weighted similarity, clamped to 0..1. Summaries add a compression bonus that grows with the number of facts covered |
| Recency | 30-day half-life exponential decay. Passages decay from their episode's `occurred_at`; facts from the later of `valid_from` and `last_accessed` (last selection or restatement). Summaries: constant 0.6. Graph: 0.8 / 0.6 / 0.4 by hop |
| Stability | Facts: 0.5 if current (0.1 if not) + authority × 0.3 + salience × 0.2. Summaries: authority × 0.6 + min(facts / 10, 1) × 0.4. Passages: 0.8 |
| Provenance | Facts: min(source episodes / 5, 1) × 0.5 + authority × 0.5, then × the best ingestion-mode coefficient among its sources. Summaries: min(facts / 10, 1) × 0.6 + authority × 0.4, no mode coefficient. Passages: 0.8 × mode coefficient |

Hot-tier tokens are subtracted from the warm budget before selection. Anything that does not fit is logged as `token_budget_exceeded`.

---

## 8. Forgetting

> **The short version:** Loom never throws away what happened unless you tell it to. It retires facts that have truly been replaced, lets things it stops using fade and then shelve themselves, compresses well-known topics into notes, and clears out guesses that never got confirmed. When you do tell it to forget something, it removes the words, everything that was known only because of them, and the traces they left in history, and puts back whatever the forgotten thing had replaced.

Loom has five mechanisms. Only an explicit forget request removes original words; the other four retire, demote, archive or compress derived knowledge. Deletions are soft, with one exception: a forgotten episode's passages are removed from the database.

![Five forgetting mechanisms in four lanes. After each episode, a model judges which related facts the new ones make untrue; the older fact is retired, summaries that cite it are invalidated, and you can overrule the call. Daily tier management decays salience, promotes, demotes and archives. Nightly, consolidation picks clusters, writes a summary with a coverage map and checks its citations, leaving uncited facts visible; then pruning clears weak procedures, stale conflicts and long-invalidated summaries. On request, a forget call removes the words and cascades.](../../assets/img/loom/07-forgetting.png)

### 8.1 Supersession is an update, not a deletion

Supersession is judged, not keyed (`supersede.rs`, ADR-019). After an episode's facts are stored, one model call sees them beside up to 80 current facts that share an entity with them, each dated by when it was asserted, and answers which are no longer true. The prompt leans toward leaving facts alone, because a wrong supersession hides something still true and a missed one costs little. "Loom uses PostgreSQL" and "Loom uses Rust" both stay current; "Loom extracts facts with Qwen3.8" retires "Loom extracts facts with gemma4". A fact is never retired by one asserted earlier, so importing old conversations late cannot undo newer knowledge, and facts from the same extraction never supersede each other. If the call fails, nothing is retired and the episode still completes.

The rule this replaced let only predicates flagged as single-valued retire anything. On live data it never retired a single fact.

You have the final say (ADR-021). The judge's calls apply at once, and the dashboard's Supersessions page lists them beside the source text. Restoring a fact makes it current again and stops that same new fact from retiring it a second time.

A superseded fact keeps its valid-time window and a pointer to its replacement; `loom_recall` with `include_historical` shows the chain.

### 8.2 Tiering: salience, promotion, demotion, archival

Hot items are always injected; warm items compete per query; archived facts are left out of similarity search but kept, and the graph still reaches them (ADR-013, migration 024).

- **Salience moves.** Selection into a package sets salience to `salience × 0.9 + 0.1`. The daily job decays it by `salience_daily_decay` (default 0.95, per namespace) raised to the days elapsed since `salience_decayed_at`, so a missed or repeated run neither skips nor doubles a day. Pinned items do not decay. Ranking's stability dimension reads the real value, and hot-budget demotion uses it to choose what leaves first.
- **Archival archives.** A warm, current, unpinned fact not selected or restated for `archival_ttl_days` (default 90, per namespace) moves to tier `archived`. Being selected through the graph, or restated by a new episode, moves it back to warm.
- **Pinning** (the `pinned` column on entities and facts) exempts an item from automatic demotion, decay and archival. There is no dashboard or API control for it yet; it is set in the database.

### 8.3 Consolidation compresses

A cluster is an entity with at least five current facts older than 48 hours, at most 20 per run (`identify_clusters`). An entity whose eligible facts were all in its active summary's cluster is skipped until it gains a fact or that summary is invalidated. The rest are taken never-attempted first, then least recently attempted (`consolidation_attempted_at`, migration 027, stamped before every attempt), so the cap rotates through the backlog and a cluster that keeps failing cannot hold a slot every night.

The source facts stay, and a summary is added above them with a coverage map that ties each claim to its facts. The prompt labels facts `F1`…`Fn` and the consolidator maps the labels back to UUIDs; asking the model to copy 36-character UUIDs meant one mistyped character failed the guard twice. Output is schema-constrained like extraction (`consolidation_v2`). The summary stores the facts it cites as its `source_facts` and the whole cluster as `cluster_facts`, and replaces the entity's previous summary, so an entity has at most one active summary. It is embedded with the embedding model before anything is written. The guard (`validate_coverage` in `worker/consolidator.rs`) rejects a summary whose map cites any fact outside the cluster (`HallucinatedFactReference`) or cites none at all (`NoCitedFacts`). A fact the map leaves out does not sink the summary. It stays out of `source_facts`, so recall still offers it on its own and no fact can disappear behind a summary that never cited it. The guard checks citations, not the paragraph: the model writes both the summary and its map, so a summary that cites only real facts can still misstate them (ADR-012). A rejected cluster gets no summary and its facts compete on their own. Synthesis uses the configured extraction model (`EXTRACTION_MODEL`), the same one that extracted the facts.

### 8.4 Pruning clears derived artifacts that never earned their place

Three independent steps (`worker/consolidator.rs::run_pruning_phase`): a failure in one is logged and the others still run. Every run writes a `loom_consolidation_log` row with counts and a `completed` or `failed` status, visible on the dashboard. Failed synthesis marks the run `failed` too, with the number of failed clusters and the first reason in `error_detail`. Pruning never touches episodes or current facts.

### 8.5 Forget on request

Entry points: the MCP tool `loom_forget` (JSON-RPC and `POST /mcp/loom_forget`; marked `destructiveHint: true` so clients can require confirmation), and `DELETE /dashboard/api/episodes/{id}` and `DELETE /dashboard/api/facts/{id}` behind Forget buttons on Entity Detail. A request names a namespace, exactly one of `episode_id` or `fact_id`, and an optional reason.

![Forget on request, step by step, in one transaction. A request to forget an episode is refused if the worker is processing it. Otherwise the episode becomes a tombstone with its words cleared, and its passages are deleted outright. Facts and procedures sourced only from it are deleted and others are detached, replaced values become current again, citing summaries are invalidated, orphaned entities are deleted, snapshot history is scrubbed, and audit query text is cleared where a package carried a forgotten item, passages included. Forgetting a single fact joins the same path at the step that restores replaced values, and leaves its episode and passages searchable.](../../assets/img/loom/08-forget-cascade.png)

Forgetting a single fact runs the fact branch only: delete, hand its slot back, invalidate citing summaries, scrub snapshots, clear audit queries. The source episode stays, and so do its passages: the fact is gone, but the words behind it can still come back in recall. To remove the words, forget the episode.

`ForgetReport` returns: `episodes_purged`, `facts_deleted`, `facts_detached`, `facts_restored`, `summaries_invalidated`, `procedures_deleted`, `passages_deleted`, `entities_deleted`, `snapshots_scrubbed`, `audit_queries_cleared`.

---

## 9. Operational notes

How the system behaves at the edges today.

| Area | Behavior | Where |
|---|---|---|
| Summaries in the package | An admitted summary replaces its source facts and carries no list of them, so the receiving model cannot trace the summary to its evidence. Verbatim passages may sit beside it, but nothing ties them to it. The facts and episodes stay in storage and remain reachable through `loom_recall` and the audit trace. | `compile.rs` |
| Summary faithfulness | The guard verifies citations, not the paragraph. A summary that cites only real facts can still combine or misstate them. | `worker/consolidator.rs`, ADR-012 |
| Uncited facts | A summary that leaves cluster facts out is kept, and those facts still compete on their own. A rejected cluster goes to the back of the queue rather than retrying first every night; failures show in `loom_consolidation_log` and on the dashboard. | `worker/consolidator.rs`, ADR-012 |
| Wrong facts | About a quarter of wrong facts still pass the check. The usual miss is a real quote that does not support the relationship. | `fact_check.rs`, ADR-020 |
| Wrong supersessions | A wrong call hides a true fact until you notice and restore it. The words behind it stay searchable meanwhile. | `supersede.rs`, ADR-021 |
| Homonyms | Identity is the name within a namespace, so two different things with one name collide into one entity. None were found when existing entities were merged; the fix is a more specific name. | ADR-015 |
| Classification latency | Every `loom_think` pays one round trip to the classification model: about 2 s with the QAT build on the reference Mac mini, longer on a cold load. A refused Ollama connection falls back to keywords in about 1.5 s. A *hung* Ollama costs one 300 s request timeout before the fallback runs; timeouts are not retried. Accepted in ADR-014. | `llm/classification.rs`, ADR-011, ADR-014 |
| Audit and forgetting | Forget clears `query_text` on any audit entry whose package carried a forgotten item, warm or hot. A query that mentioned the forgotten words but retrieved nothing linked to them cannot be found this way, and neither can one whose passage has since been rebuilt under a new id. | `db/forget.rs` |
| Archived facts | Out of similarity search, still reachable by naming an entity (graph). | `retrieve.rs` |
| Summary recency | Summaries score a constant 0.6 on recency; facts and episodes decay with age. | `rank.rs` |

**Retrieval is similarity first, compilation second.** FactLookup, summary lookup and procedure lookup are pgvector cosine searches, and passage search adds full-text matching to one. What separates Loom from RAG is everything after the search: typed stores, the authority hierarchy, corroboration counted as provenance, ingestion-mode coefficients, per-task weighting, a fixed budget where original words go first and summaries displace their own facts, use that feeds back into salience and recency, and an audit trail of what lost and why.

*Updated December 30, 2026 to match Loom at `0b26964`: verbatim passages in every recall, extraction that reasons first and knows who the owner is, facts checked against their episode before storage, open predicates, supersession judged by a model with the user's final say, summaries that own only the facts they cite, and names that still resolve after a merge.*

---

**Photo by [Steve A Johnson](https://unsplash.com/@steve_j) on [Unsplash](https://unsplash.com/photos/a-computer-chip-is-shown-in-front-of-a-black-background-ZuqPSk-Ec-A)**
