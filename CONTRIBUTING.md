# Contributing

Keep invoice rules in `server/domain.js` and keep provider-specific behavior behind the existing adapters. Prefer small changes that preserve demo mode and do not make a live account necessary for tests.

Before submitting a change, run:

```powershell
npm.cmd run lint
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

Add a focused test when changing validation, persistence, extraction, or idempotency behavior. Use fictional data only. Never add credentials, real invoices, private workflow exports, or personal mailbox content. Review `git diff --cached --name-only` before committing.
