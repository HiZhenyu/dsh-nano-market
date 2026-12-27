![Multiple data sources connect into DSH; results render as charts and reports](preview.svg)

## What it is

Your data-analysis workspace for DeepSeek Harness: connect local files, databases, Feishu/Google Sheets and BigQuery, reference a source with `@`, and ask questions in plain language. The plugin automatically attaches real schemas and data samples to the model context, and the model can run read-only SQL queries against the source for exact aggregations.

## Core features

### 1. Multi-source connectors (10 source kinds)
- **Works out of the box**: bundled demo dataset (orders, customers, refunds) — no accounts required.
- **Local files**: folders or single files in CSV, TSV, JSON, JSONL, Excel (.xlsx/.xls), and Parquet. Plain-text files such as `.txt` and `.md` are ignored as tables.
- **Databases**: SQLite (opened read-only via built-in `node:sqlite`), PostgreSQL, MySQL / MariaDB, and ClickHouse.
- **Cloud data & spreadsheets**: BigQuery, Lark/Feishu Sheets, Lark/Feishu Base (including wiki links), and Google Sheets.

### 2. Guided setup with preview and test connection
Add sources from the sidebar **Data sources** panel. Preview real tables, columns and sample rows before saving. Each source row shows a status indicator, and the detail view offers **Test connection** (with per-source CLI prerequisite checks and install links) plus manual schema refresh. Dependencies are never installed silently.

### 3. Unified credential center
- **Google single sign-on across Sheets & BigQuery**: one OAuth consent can cover both Sheets and BigQuery scopes (incremental scope merging), with loopback browser OAuth, QR/link flow, JSON credential import, or `gcloud auth login` (tokens stay in gcloud ADC). Multiple Google accounts are supported; re-authorizing the same email merges scopes in place rather than creating duplicate files.
- **Feishu setup**: guided lark-cli setup or direct App ID / App Secret entry with QR authorization.
- **Security**: credential files are stored with `0600` permissions, and passwords/secrets are masked in UI snapshots.

### 4. `@` reference with automatic data context
Type `@` in the composer, pick a source (or drill down to a table), and ask your question. Before the model runs, the plugin pre-reads column schemas and real sample rows and injects them into context:
- Straightforward questions are answered directly from the attached data;
- For exact full-table statistics, cross-table joins or filtered lookups, the model uses the built-in read-only `datavoice_query` tool (native SQL pushdown on SQL engines, isolated in-memory SQLite for non-SQL sources) and receives structured JSON results.

### 5. Table profiles
Each table has a local profile file (schema snapshot, probe timestamp, business tags and notes). Real queries always read from the source; refreshing a schema updates the snapshot without erasing existing profile notes.

## Scope and roadmap

Data is pulled on demand — no local data warehouse or background sync jobs. Self-evolving business rule approvals, composable workflows, and report/dashboard exports are planned for later phases (tracked in GitHub issues #76–#78).
