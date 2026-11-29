# Architecture

Ledgerly keeps invoice rules separate from provider and storage choices. The current boundaries are intentionally small JavaScript modules so the project remains easy to run on Windows without a compile step.

```mermaid
flowchart LR
  Mail[Gmail label] --> N8N[n8n Cloud]
  Reviewer[Reviewer browser] --> Vite[React and Vite]
  Vite --> API[Express API]
  N8N -->|multipart plus ingestion secret| API
  API --> Intake[Upload and email intake]
  Intake --> Docs[PDF text and local OCR]
  Docs --> Extract[Demo fixtures or NVIDIA]
  Extract --> Rules[Accounting validation and duplicate checks]
  Rules --> Review[Manual review queue]
  API --> Repo[SQLite or Supabase repository]
  API --> Files[Local uploads or private Supabase Storage]
  Review -->|reviewer approval| Ledger[Demo ledger adapter]
  Ledger --> Repo
```

## Boundaries

- `server/domain.js` owns currency precision, integer-minor-unit calculations, invoice validation, and duplicate matching. Provider outputs are treated as untrusted input and remain subject to these rules.
- `server/services/invoice-extraction.js` persists extraction outcomes and applies domain validation. `server/adapters/extraction.js` selects exact-file demo fixtures or the configured live provider.
- `server/adapters/document-text.js` reads embedded PDF text and OCRs unreadable pages or photos locally. `server/adapters/nvidia-client.js` sends page-labelled text to NVIDIA.
- `server/adapters/sqlite.js` and `server/adapters/supabase.js` implement the repository and storage interfaces. SQLite and the local file store are the default demo. Supabase is opt-in.
- `server/email-intake.js` handles a machine-authenticated one-attachment request. It uses the same storage and extraction path as manual uploads. Reviewer routes use Supabase token verification and active membership separately.
- `server/adapters/ledger.js` selects the posting adapter. SQLite uses a transaction and unique invoice constraint; Supabase calls a backend RPC protected by unique constraints.
- `client/src/main.jsx` is the current reviewer interface. It consumes the HTTP API and uses only the Supabase public browser key for Auth.

## Record lifecycle

```text
uploaded -> extracting -> needs_review -> approved -> posted
                                  |           |
                                  +-> rejected +-> duplicate
```

Extraction never approves a record. Unknown or unsupported document types, unclear payment state, missing evidence, arithmetic differences, and duplicate warnings remain visible for a person to resolve. Possible receipt matches are warnings because two legitimate transactions can have equal totals.
