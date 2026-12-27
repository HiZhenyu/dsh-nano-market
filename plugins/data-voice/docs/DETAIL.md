![Connect data sources into DSH with structured Data Profiles and clear analysis](preview.svg)

## What it is

DataVoice (数说) is your data-analysis workspace for DeepSeek Harness. Configure your data sources up front (**Data-Source**), capture how and when to use each table in its **Data Profile** (数据档案), and move into analysis (**Data-Analyze**) — either by naming a table/source directly or simply asking a question and letting the AI find and validate the right tables.

## Core features

### 1. Data sources (Data-Source)
10 connector types: bundled demo CSVs, local files (CSV, TSV, JSON, JSONL, Excel, Parquet), SQLite, PostgreSQL, MySQL/MariaDB, ClickHouse, BigQuery, Feishu Sheets, Feishu Base, and Google Sheets. Preview before saving; sources are saved only after connection tests pass.

### 2. Data Profiles (数据档案)
Each source or table has a structured Data Profile visible in the sidebar ("数据档案" tab on a table, or "源数据档案" button at the top):
- **Part 1 — Overview**: one-line summary, when to use the table, when not to use it, grain and search keywords.
- **Part 2 — Rules**: six well-defined buckets — ask-users clarifications, business & SQL-formatting rules, metric formulas, enum-value scenarios, join rules, and canonical example SQL templates.

Profiles are stored as plain JSON on disk and written **only by plugin code after schema validation** (never hand-edited by the AI into drifting formats). No separate aggregate index file is maintained: overviews are assembled dynamically in real time.

### 3. Progressive table matching (`datavoice-table-matching` skill)
When you ask a question without naming a table, the AI:
1. Reads the live overview list (optionally keyword-filtered);
2. Picks 2–5 candidate tables and reads only their full rule profiles;
3. Pulls a few real sample rows via `datavoice_query` to verify fit;
4. Asks clarifying questions when matching `ask_users` rules, then queries using approved formulas, enum subsets, join rules and example SQL.

### 4. Experience feedback with approval (`datavoice-rules-archive` skill)
Useful business rules learned during analysis can flow back into Data Profiles with strict quality control:
- **Three-way filter**: only stable, must-keep rules become proposals; one-off filters, concrete metric values, secrets and unconfirmed guesses are discarded; unverified single-case notes are deferred.
- **Two approval paths (personal approval)**:
  - Approve/reject proposals directly in the sidebar Data Profile view (each card states exactly where it will be written);
  - Or confirm right in chat when the AI asks — both paths share the same backend logic.
- **Deterministic numbering**: formal rule IDs are assigned only on approval (first approved gets the next number, concurrent approvals never collide, rejected proposals consume no IDs). Refreshing schema snapshots never overwrites approved rules or overviews.

## Roadmap

Next: deepen **Data-Analyze** internal capabilities (fetching, profiling, verification inside the analysis process) and enrich connectors on demand. Later phases focus on **Data-Report** (standardized reports, charts, Feishu docs and HTML report exports — see issue #78).
