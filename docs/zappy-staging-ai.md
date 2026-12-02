# Zappy AI provider configuration

Zappy is the customer-facing name. Its API server can call an OpenAI-compatible
non-streaming `/v1/chat/completions` service, including a verified ADI/Ollama API.
Ollama documents this compatibility at https://docs.ollama.com/api/openai-compatibility;
its supported API subset does not prove a particular installed model passes our tests.
The browser never receives the provider address, model credential, or API key.

## Configure ADI

Set these in the protected API environment file for the intended environment:

```dotenv
ZAPPY_AI_BASE_URL=<confirmed private ADI address ending in /v1>
ZAPPY_AI_MODEL=<exact installed model that passes Zappy tool evaluations>
ZAPPY_AI_API_KEY=<ADI gateway key, or blank for a trusted private keyless service>
```

Configure BASE_URL and MODEL together. Do not include `/chat/completions` in the
base URL. HTTPS works for gateways; HTTP is accepted only for loopback, private
IPv4, Tailscale addresses/names, or single-label private service names. Keep
private services restricted by Tailscale grants/firewall/network isolation.
Do not publicly expose Ollama to make GitHub or customer browsers reach it.

On 2026-12-01, myorder-server's Tailscale inventory listed `adi-core` as
`100.100.41.116` (`adi-core.tail79d567.ts.net`), offline. A read-only attempt to
port 11434 timed out. `http://100.100.41.116:11434/v1` is therefore a candidate,
not a verified endpoint. Installed models and gateway authentication are unknown.
No live configuration was changed by this adapter implementation.

All completions, including upsells and account/cart tool loops, use this selected
model. Requests have a 30-second deadline, no redirects, a bounded response body,
and validation of the returned assistant/tool-call structure. Error logs do not
include provider bodies, credentials, configuration values, or network exceptions.

## Existing OpenAI installations and outage behavior

Only when **all three** ZAPPY_AI settings are blank does the server retain the
legacy `OPENAI_API_KEY` / `gpt-4o-mini` configuration. Partial new configuration
fails closed. The legacy key is never sent to an ADI/custom endpoint, even if
both credentials exist. There is no automatic switch to OpenAI after an ADI
failure. An invalid configuration or provider error uses the existing catalog
fallback (`X-Zappy-Source: fallback`); a successful model reply uses `ai`.

A catalog fallback is not live human assistance. The CSR inbox/takeover and
approved knowledge workflow remain specified in `ZAPPY_ADI_CSR_HANDOFF.md` and
must be implemented and tested separately. Do not claim a CSR was contacted
unless the server has durably saved a real handoff.

## Test before activating

1. Confirm ADI's API address and exact tool-capable model from myorder-server
   and the API container, without sending customer data.
2. Use synthetic data for model capability and tool-call evaluation. Merely
   listing a model is not proof it can reliably use Zappy's tools.
3. GitHub Actions → **Zappy live eval (staging provider)** is manual-only.
   Set staging environment variables `ZAPPY_AI_BASE_URL` and `ZAPPY_AI_MODEL`,
   and optional environment secret `ZAPPY_AI_API_KEY`. For private ADI, set
   `ZAPPY_AI_USE_TAILSCALE=true` and allow the existing staging runner identity
   only to ADI's required port. The workflow uses existing
   `STAGING_TS_OAUTH_CLIENT_ID` / `STAGING_TS_OAUTH_SECRET`; no broad grants.
   Legacy-only evaluation may still use `STAGING_OPENAI_API_KEY`. An explicitly
   enabled live evaluation fails, rather than silently skipping, if config is invalid.
4. Test catalog answers, explicit cart confirmation, variant identity, own-order
   lookups, cross-customer denial, prompt injection, and provider failure in staging.
5. Activate production only after these gates and approval. Keep rollback to the
   prior environment configuration available. A local mocked test is not evidence
   that the actual ADI model or connection works.

The adapter reads configuration per request. Compose environment changes still
require recreating the API container through the approved release process.
