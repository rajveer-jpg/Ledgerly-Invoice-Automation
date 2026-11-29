import { validateInvoice } from '../domain.js';
import { ExtractionError } from '../adapters/nvidia-client.js';
import { blankData } from '../adapters/extraction.js';

export function createInvoiceExtractionService({ repo, extractor, now = () => new Date().toISOString() }) {
  return async function extractIntoRecord(invoice, file, reviewerId = null) {
    let found;
    try {
      found = await extractor.extract(file);
    } catch (error) {
      const reason = error instanceof ExtractionError ? error.message : 'Extraction failed unexpectedly. Retry extraction.';
      const failed = await repo.save({
        ...invoice,
        source: 'nvidia-error',
        data: blankData(),
        status: 'needs_review',
        issues: [{ field: 'extraction', reason, severity: 'error' }],
        updated_at: now()
      });
      await repo.log(invoice.id, 'extraction_failed', { provider: 'nvidia', code: error.code || 'unexpected_error', reason }, reviewerId);
      if (repo.recordExtraction) await repo.recordExtraction(invoice.id, 'nvidia-error', { error: reason });
      return failed;
    }

    const data = found.data || blankData();
    const checked = found.data
      ? validateInvoice({ ...data, id: invoice.id, sha256: invoice.sha256 }, await repo.list())
      : { issues: [{ field: 'document', reason: found.message, severity: 'error' }] };
    const extractionIssues = (found.reviewReasons || []).map(issue => ({ ...issue, severity: 'error' }));
    const issues = [...checked.issues, ...extractionIssues];
    const saved = await repo.save({
      ...invoice,
      data,
      status: 'needs_review',
      source: found.source,
      issues,
      extractionEvidence: found.evidence || null,
      updated_at: now()
    });
    await repo.log(invoice.id, 'extracted', { source: found.source, matched: !!found.data, message: found.message }, reviewerId);
    if (repo.recordExtraction) {
      await repo.recordExtraction(invoice.id, found.source, {
        data,
        evidence: found.evidence || null,
        reviewReasons: found.reviewReasons || [],
        pageMethods: found.pageMethods || [],
        message: found.message
      });
    }
    return saved;
  };
}
