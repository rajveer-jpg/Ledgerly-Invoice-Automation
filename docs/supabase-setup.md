# Supabase setup for local development

Supabase mode is opt-in. The default remains the local SQLite demo. Supabase mode uses Supabase Auth for password sign-in, a service-role backend client for protected data operations, Postgres row-level security, and a private Storage bucket for original invoices. The browser receives only the project URL and public anon/publishable key.

## 1. Create the project and apply the migration

1. Create a Supabase project and keep its database password and API secrets private.
2. In the project dashboard, open **SQL Editor → New query**.
3. Open `supabase/migrations/20261129000001_invoice_workflow.sql` in VS Code, copy the whole migration, paste it in the SQL editor, and click **Run**.
4. Repeat the process in order for `supabase/migrations/20261130000002_invoice_queue_indexes.sql`.
5. Confirm both queries complete. The first creates reviewer membership, invoices, private document metadata, extraction results, review events, posting attempts, the demo ledger, RLS policies, a private storage bucket, and backend-only approval/posting functions. The second adds queue and history indexes.

## 2. Create your reviewer login

1. Open **Authentication → Users → Add user → Create new user**.
2. Enter your email and a strong password. Confirm the email in the dashboard if email confirmation is enabled for the project.
3. In **Authentication → Users**, copy the user's UUID. In **SQL Editor**, run this statement with that UUID:

```sql
insert into public.reviewer_memberships(user_id, role, active)
values ('<YOUR_AUTH_USER_UUID>'::uuid, 'reviewer', true)
on conflict (user_id) do update set role = 'reviewer', active = true;
```

Replace `<YOUR_AUTH_USER_UUID>` with the UUID copied from the Auth user row. The statement should insert or update one row. Only accounts with an active `reviewer` or `admin` membership can use invoice APIs.

## 3. Confirm original documents stay private

1. Open **Storage → Buckets**.
2. Confirm `invoice-originals` exists and its **Public** setting is off. The migration sets it to private and limits uploads to PDF, PNG, JPEG, and WebP up to 15 MB.
3. Do not turn on public access. The app creates a signed preview URL only after the backend verifies the reviewer token and membership; the URL expires after 60 seconds.

## 4. Configure the app for the local URL

1. Copy `.env.example` to `.env` in the project root.
2. In the Supabase dashboard, get the **Project URL** and **publishable key** (or legacy anon public key) from **Project Settings → API Keys**. Put them only in the browser variables:

```dotenv
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_PUBLISHABLE_OR_ANON_PUBLIC_KEY
```

3. Set backend-only variables in that same ignored `.env` file:

```dotenv
PERSISTENCE_MODE=supabase
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_SECRET_KEY=YOUR_SERVER_SECRET_KEY
SUPABASE_STORAGE_BUCKET=invoice-originals
```

Get a **secret key** from **Project Settings → API Keys** (or use the legacy `service_role` key if that is what the project currently provides). Never rename it with a `VITE_` prefix or paste it into frontend source. Supabase maps secret keys to the `service_role` database role; they bypass RLS, so this server performs token and membership checks before using them. The Vite build exposes only `VITE_` variables to the browser.

4. Open **Authentication → URL Configuration**. Set **Site URL** to `http://127.0.0.1:5173` and add `http://127.0.0.1:5173/**` to the redirect URLs. The backend API remains at `http://127.0.0.1:3001` and Vite proxies `/api` requests to it.
5. Restart the app with `npm run dev`, visit **http://127.0.0.1:5173**, and sign in with the reviewer email/password. If sign-in succeeds but invoice access says the account is not an active reviewer, rerun the membership SQL and confirm it affects one row.

To return to local demo mode, set `PERSISTENCE_MODE=demo` (or remove that line), then restart `npm run dev`. Supabase credentials are not used in demo mode.

## Checks that need your Supabase project

Local tests exercise token rejection/acceptance with a mocked Auth client, reviewer-membership decisions, adapter behavior, duplicate rules, and idempotent posting against an isolated SQLite database. They do not contact your Supabase account. After applying the migration, verify the SQL runs in your project, create the Auth user and membership, confirm the bucket is private, and sign in through the local UI. Those dashboard and live-token checks require your project URL and account.
