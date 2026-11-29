import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = JSON.parse(fs.readFileSync(new URL('./gmail-invoice-intake.json', import.meta.url), 'utf8'));
const nodeNamed = name => workflow.nodes.find(node => node.name === name);

test('Gmail workflow polls existing read/unread label messages and downloads supported attachments', () => {
  const gmail = nodeNamed('Find pending Gmail messages and download attachments');
  assert.equal(gmail.parameters.returnAll, true);
  assert.equal(gmail.parameters.simple, false);
  assert.equal(gmail.parameters.options.downloadAttachments, true);
  assert.equal(gmail.parameters.filters.readStatus, 'both');
  assert.match(gmail.parameters.filters.q, /label:InvoiceAgent-Test/);
  assert.match(gmail.parameters.filters.q, /-label:InvoiceAgent-Processed/);
  assert.match(nodeNamed('Split supported attachments').parameters.jsCode, /\.pdf/);
  assert.match(nodeNamed('Split supported attachments').parameters.jsCode, /\.webp/);
  assert.match(nodeNamed('Split supported attachments').parameters.jsCode, /\$input\.all\(\)/);
});

test('workflow posts one attachment per request and adds processed label only downstream of successful uploads', () => {
  const http = nodeNamed('Send attachment to Ledgerly (same record on retry)');
  assert.match(http.parameters.url, /\$json\.ledgerlyBaseUrl.*\/api\/invoices\/ingest/);
  assert.equal(http.parameters.contentType, 'multipart-form-data');
  const fields = http.parameters.bodyParameters.parameters;
  assert.equal(fields[0].parameterType, 'formBinaryData');
  assert.equal(fields[0].name, 'file');
  assert.deepEqual(fields.slice(1).map(field => field.name), ['mailbox', 'messageId', 'attachmentId', 'filename', 'mimeType']);
  assert.equal(http.parameters.genericAuthType, 'httpHeaderAuth');
  assert.match(http.notes, /X-Ledgerly-Ingest-Secret.*no Bearer prefix/);
  assert.equal(http.retryOnFail, true);
  assert.equal(workflow.connections[http.name].main[0][0].node, 'Mark message processed only after all eligible uploads succeed');
  assert.equal(workflow.connections['Ledgerly Cloudflare base URL (paste URL here)'].main[0][0].node, http.name);
  assert.equal(workflow.connections['Has supported attachment?'].main[1][0].node, 'Mark message with no supported attachments processed');
});

test('Cloudflare public base URL has one obvious workflow setting', () => {
  const settings = workflow.nodes.filter(node => node.name.includes('Cloudflare base URL'));
  assert.equal(settings.length, 1);
  assert.equal(settings[0].parameters.assignments.assignments[0].name, 'ledgerlyBaseUrl');
  assert.equal(settings[0].parameters.assignments.assignments[0].value, 'https://YOUR-QUICK-TUNNEL.trycloudflare.com');
  assert.equal(settings[0].parameters.includeOtherFields, true);
});

test('workflow export contains no attached credential records', () => {
  assert.ok(workflow.nodes.every(node => node.credentials === undefined));
  assert.doesNotMatch(JSON.stringify(workflow), /nvapi-|sb_secret_/i);
});
