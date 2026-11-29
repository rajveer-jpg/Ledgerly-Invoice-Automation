# Manual test guide

Start the app with `npm.cmd run dev` and open `http://127.0.0.1:5173`. The PDFs below are fictional. Fixture results appear only when the exact sample file is uploaded.

| File | Expected result |
|---|---|
| `samples/northstar-invoice-NS-2048.pdf` | Valid unpaid supplier invoice; Northstar Paper Co., NS-2048, USD 132.00. Approve and post; the ledger reference appears. |
| `samples/northstar-invoice-NS-2048-different-file.pdf` | Different bytes but normalized supplier/invoice number match the Northstar sample; duplicate issue blocks approval. |
| `samples/fictional-discounted-invoice.pdf` | Subtotal 100.00 less an included 10.00 discount gives net 90.00; tax 9.00; gross 99.00. Discount is not counted twice. |
| `samples/fictional-delivery-charge-invoice.pdf` | Net 100.00 plus tax 10.00 plus a separate 5.00 charge gives gross 115.00. |
| `samples/fictional-unreadable-tax-receipt.pdf` | VAT tax remains blank/unknown and VAT summary says Unknown. Gross cannot reconcile until tax is reviewed. |
| `samples/fictional-wrong-total-invoice.pdf` | Review issue says expected USD 110.00, found USD 112.00, difference +USD 2.00. |
| `samples/fictional-unclear-document.pdf` | Credit memo is an unsupported document type and payment status is unclear; both reasons appear and approval is blocked. |
| `samples/fictional-receipt-same-amount-a.pdf` then `samples/fictional-receipt-same-amount-b.pdf` | Second receipt gets a possible-match warning. Compare the documents, then check the separate-purchase confirmation to approve it. |

## Duplicate delivery checks

- Upload the Northstar sample twice with the normal UI: the second invoice is flagged for identical bytes.
- Upload `northstar-invoice-NS-2048-different-file.pdf`: different bytes still trigger the normalized supplier and invoice-number check.
- To exercise the email attachment idempotency key, run this PowerShell command twice from the project folder. Both responses return the same invoice ID; the second has `duplicateDelivery: true` and does not create another invoice row:

```powershell
curl.exe -F "document=@samples/northstar-invoice-NS-2048.pdf;type=application/pdf" `
  -F "emailAttachmentKey=demo-message-001:attachment-001" `
  http://127.0.0.1:3001/api/invoices
```

## Retry-safe posting

On an approved invoice, click **Post to ledger** twice quickly or repeat the `POST /api/invoices/{id}/post` request. The ledger reference stays the same and only one ledger row exists for that invoice.

## Live NVIDIA extraction check

1. In the ignored root `.env`, set `PERSISTENCE_MODE=supabase`, `EXTRACTION_PROVIDER=nvidia`, a rotated `NVIDIA_API_KEY`, and `NVIDIA_MODEL=nvidia/nemotron-3-ultra-550b-a55b`.
2. Restart with `npm.cmd run dev` and sign in as an authorized Supabase reviewer.
3. Upload `samples/northstar-invoice-NS-2048.pdf`. Confirm the original preview appears beside fields labelled **LIVE NVIDIA EXTRACTION**, then compare every field and any page/evidence review reasons before manual approval.
4. Take a clear phone photo of a fictional/authorized invoice, upload the JPG/PNG, and confirm local OCR is used before extraction. For a mixed PDF, verify scanned pages are marked for review when OCR cannot read them.
5. To test retry behavior, temporarily unset or replace the key with an invalid value, upload a document and confirm the plain-language failure remains on the invoice. Restore a valid rotated key and use **Retry extraction on this record**; it must keep the same record and document.

The automated suite uses mocked NVIDIA responses and injected OCR; these steps are the separate live API and real OCR checks.
