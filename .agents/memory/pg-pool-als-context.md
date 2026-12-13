---
name: pg-pool AsyncLocalStorage context preservation
description: Why pool.connect callbacks in src/db/index.ts must be wrapped with AsyncResource.bind to prevent cross-user audit context mixing under pool contention.
---

When all connections in a `pg` `Pool` are busy, `pg-pool` queues `pool.connect(cb)` (used internally by `pool.query()`) and invokes the queued callback synchronously inside whichever request calls `client.release()`.

**Why:** Without `AsyncResource.bind`, `auditContextStorage.getStore()` inside `client.query` inherits the releasing request's `AsyncLocalStorage` instead of the waiting request's context, causing cross-user/cross-route contamination in `audit_logs` (both in direct PG and transaction-pooler modes) whenever `pool.waitingCount > 0`.

**How to apply:** Keep `pool.connect` callback binding via `AsyncResource.bind` inside `attachAuditPoolHooks`, and never replace or unwrap `pool.connect` without preserving async context propagation.
