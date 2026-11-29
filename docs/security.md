# Security and privacy

## Secrets and Git

- Keep root `.env` local. `.gitignore` excludes `.env` files, SQLite databases, uploaded documents, credential files, and private-key files. Only specifically named fictional PDFs in `samples/` are allowlisted; do not add real documents there.
- Commit `.env.example` with blank values only. Browser `VITE_` values may contain only the Supabase project URL and public anon/publishable key. Supabase secret/service-role keys, `NVIDIA_API_KEY`, and `N8N_INGEST_SECRET` are backend-only.
- Before the first commit or a public release, inspect the staged file list. This checkout currently has no existing commit history, so history scanning does not apply until commits exist.
- If a credential was ever committed, assume it is compromised: revoke/rotate it with its provider. Do not rely on deleting the visible file or rewriting history as a replacement for rotation.

## Document data

- Use fictional fixtures only in this repository. Do not commit customer invoices, mailbox exports, screenshots, OCR output, provider responses, or signed preview URLs.
- Supabase originals belong in the private `invoice-originals` bucket. Preview URLs are signed for a short lifetime after reviewer verification.
- Extraction output is untrusted and never posts automatically. Review all fields against the original before approval.
- The ingestion secret is a machine-to-machine credential. Keep it in the backend `.env` and n8n Header Auth credential, not in the workflow export or browser.

## Local release checks

```powershell
git status --short
git diff --cached --name-only
npm.cmd test
npm.cmd run build
npm.cmd audit
```

Do not stage `node_modules`, `dist`, `.env`, database files, uploads, or unapproved sample documents. The npm audit command needs access to the npm registry. Supabase policies, mailbox permissions, Cloudflare exposure, and actual provider credentials require account-level checks.
