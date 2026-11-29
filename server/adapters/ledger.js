export function createLedger(repo) {
  return { post(invoice, reviewerId) { return repo.post(invoice, reviewerId); } };
}
