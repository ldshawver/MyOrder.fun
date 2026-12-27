# Zappy ADI / CSR handoff — staging acceptance report

Status: ready for staging migration and configuration; not deployed.

## Configuration

Set these values only in the protected staging environment file:

```dotenv
ZAPPY_AI_BASE_URL=https://VERIFIED_PRIVATE_ADI_HOST/v1
ZAPPY_AI_MODEL=VERIFIED_ADI_MODEL
ZAPPY_AI_API_KEY=<adi-myorder-dedicated-credential>
ORDER_NOTIFICATION_WORKER_ENABLED=1
```

The browser receives none of these values. Missing or unreachable ADI now
fails closed to `queued` (waiting for CSR); OpenAI and other paid/public fallbacks are
not used.

## Acceptance coverage

- State preservation: `assistant` (AI active), `queued` (waiting for CSR),
  `claimed` (CSR active), and `closed` (resolved) retain the same thread id, order context, transcript and reason.
- Customer request, ADI failure, and `NEEDS_CSR` all atomically enter the CSR
  queue. A CSR with an eligible active shift can claim or take over an AI chat.
- Claim, resolve, and return-to-AI transitions are tenant-scoped, audited, and
  cancel undelivered push/SMS escalation jobs. Conditional updates prevent a
  second CSR from acquiring the same thread. Returning to AI and requesting a CSR
  again opens a new deduplicated escalation cycle, whereas same-cycle repeated
  requests cannot enqueue duplicate alerts.
- Push goes immediately to each eligible active-shift CSR; SMS is durably due
  after 120 seconds. The worker rechecks current thread/shift eligibility at
  dispatch, treats uncertain delivery as non-retriable, and exposes
  `setSupportEscalationEventHook` for later audible/LED integration.
- Customer and CSR chat continue to use the existing Orders and Speed Register
  components. CSR-owned conversations never run the ADI completion path.

## Verification performed

- `pnpm --filter @workspace/api-server typecheck`
- `pnpm --filter @workspace/platform typecheck`
- `pnpm --filter @workspace/api-server exec vitest run src/routes/__tests__/zappyAiConfig.test.ts`
- `pnpm --filter @workspace/db exec tsx scripts/migration-lineage.test.ts`

The supplied ADI credential was not present in the workspace, so no live-gateway
request or staging deployment was attempted. Before release, run the existing
PostgreSQL support-chat integration suite with a disposable database and a
staging smoke test covering private-gateway latency, a simultaneous claim, and
the 120-second escalation timer. The authenticated SSE UI/API path remains a staging acceptance item.
Migration 0100 is additive after 0098 and 0099; existing persisted state values and
active-context uniqueness remain unchanged for rollback compatibility.
