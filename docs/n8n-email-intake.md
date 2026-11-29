# Gmail intake with n8n Cloud

Import [`n8n/gmail-invoice-intake.json`](../n8n/gmail-invoice-intake.json). The export contains no account credentials. The workflow polls the `InvoiceAgent-Test` Gmail label, includes messages already in that label, downloads each supported PDF or photo, and calls Ledgerly once per attachment. It adds `InvoiceAgent-Processed` only after the attachment uploads in that message succeed. Delivery retries use the mailbox/message/attachment identity and return the existing record.

## Configure n8n

1. Create Gmail labels `InvoiceAgent-Test` and `InvoiceAgent-Processed`; apply the test label to a message with PDF/JPG/PNG/WebP attachments.
2. Import the JSON and select your Gmail OAuth credential in the Gmail search and label nodes. Select your actual `InvoiceAgent-Processed` label in the two label nodes.
3. In the node **Split supported attachments**, replace `gmail-primary` with a stable identifier for that mailbox if needed.
4. Keep Ledgerly running locally. Start the Quick Tunnel in another PowerShell window:

   ```powershell
   cloudflared tunnel --url http://127.0.0.1:3001
   ```

5. In the node **Ledgerly Cloudflare base URL (paste URL here)**, enter the printed HTTPS base URL without a trailing slash. This is the workflow's one base-URL setting.
6. Create an n8n **Header Auth** credential for the upload node. Set header name to `X-Ledgerly-Ingest-Secret` and its value to the raw `N8N_INGEST_SECRET` from the ignored root `.env` file. Do not add `Bearer `.
7. Activate the workflow. A supported message is marked processed only after the successful upload requests. If one request fails, the next poll retries the message; successful attachments resolve to their existing records.

The machine endpoint is `POST /api/invoices/ingest`, with multipart field `file` and text fields `mailbox`, `messageId`, `attachmentId`, `filename`, and `mimeType`. Health is `GET /api/health`. The n8n endpoint authenticates only with `X-Ledgerly-Ingest-Secret`; reviewer endpoints continue to require a verified Supabase reviewer session.

The exported node uses n8n's downloaded binary property key as the attachment identity. This is stable for repeat polling of the same Gmail message in the current workflow configuration. Confirm behavior with your mailbox before production use. Import tests inspect the JSON locally but cannot validate Gmail OAuth, Cloudflare, or the n8n Cloud runtime.
