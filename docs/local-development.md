# Local development

## Requirements and startup

- Windows 10/11, PowerShell, Node.js 20 or newer, and npm.
- VS Code is optional.

From the project directory:

```powershell
npm.cmd install
Copy-Item .env.example .env
npm.cmd run dev
```

Open <http://127.0.0.1:5173>. The Express API is at `http://127.0.0.1:3001`; `GET /api/health` reports the active mode and extraction provider without returning credentials. Stop both development processes with Ctrl+C.

The root `.env` is ignored by Git. Keep actual credentials there and never use a `VITE_` prefix for backend secrets. Restart the backend after changing backend variables.

## Local demo mode

The template defaults to `PERSISTENCE_MODE=demo` and `EXTRACTION_PROVIDER=demo`. Local SQLite is stored under `data/`; originals are under `uploads/`. Upload `samples/northstar-invoice-NS-2048.pdf` first. It has a matching exact SHA-256 fixture. Other sample PDFs exercise validation; an arbitrary file has no canned extraction.

Regenerate the fictional samples and matching fixtures with:

```powershell
npm.cmd run demo:samples
```

## Optional Supabase and NVIDIA services

Use the steps in [Supabase setup](supabase-setup.md) to configure a project, reviewer account, migration, and private bucket. Use the backend-only `NVIDIA_API_KEY` and optional `NVIDIA_MODEL` settings in `.env` to enable live extraction. `NVIDIA_API_KEY` never belongs in a Vite variable. See [n8n email intake](n8n-email-intake.md) for the local tunnel and Cloud workflow.

## Commands

```powershell
npm.cmd run dev       # API and Vite together
npm.cmd test          # node:test unit and integration tests
npm.cmd run test:smoke
npm.cmd run build
```

To run only the API, use `npm.cmd run dev:api`. To run only Vite, use `npm.cmd run dev:web`.
