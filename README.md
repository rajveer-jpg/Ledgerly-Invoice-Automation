# Ledgerly

Ledgerly is a personal invoice review app built with React, Vite, Node.js, Express, and SQLite. Supabase can replace local persistence and private file storage; NVIDIA Nemotron and n8n provide optional extraction and email intake. Invoice posting always remains a manual reviewer action.

## Start locally

Use Node.js 20 or newer. See [Local development](docs/local-development.md) for Windows setup, demo mode, optional providers, and commands.

```powershell
npm.cmd install
npm.cmd run dev
```

Open <http://127.0.0.1:5173>. The backend listens on port 3001. Upload `samples/northstar-invoice-NS-2048.pdf` first. Only exact SHA-256 matches to fictional fixtures get demo extraction; arbitrary files are left blank and labelled as needing live extraction.

## Project map

- `client/` — reviewer dashboard and document preview.
- `server/domain.js` — accounting validation and duplicate rules.
- `server/adapters/` — SQLite, Supabase, document OCR, extraction, and ledger adapters.
- `supabase/migrations/` — ordered database migrations.
- `n8n/` — credential-free Gmail intake workflow export.
- `samples/` — allowlisted fictional PDFs for demo and manual checks.
- `docs/` — architecture, local setup, n8n, Supabase, security, and manual testing.

## Checks

```powershell
npm.cmd run lint
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

Tests use local SQLite and mocked provider/auth responses. Live Supabase, NVIDIA, Gmail, and n8n Cloud checks require your accounts. Read [Security and privacy](docs/security.md) before making the repository public. This project is released under the MIT License; see [LICENSE](LICENSE).
