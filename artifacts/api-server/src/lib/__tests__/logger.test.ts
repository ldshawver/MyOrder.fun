import { PassThrough } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { LOG_REDACTION_PATHS } from "../logger";

function emittedRecord(fields: Record<string, unknown>) {
  const sink = new PassThrough();
  let output = "";
  sink.on("data", (chunk) => { output += chunk.toString(); });
  pino({ redact: LOG_REDACTION_PATHS }, sink).info(fields, "synthetic diagnostic");
  return JSON.parse(output) as Record<string, unknown>;
}

describe("logger credential redaction", () => {
  it("redacts HTTP credentials, provider assertions, and raw provider payloads", () => {
    const values = {
      authorization: "Bearer synthetic-authority",
      cookie: "session=synthetic-cookie",
      apiKey: "synthetic-api-key",
      signature: "synthetic-provider-signature",
      assertion: "synthetic-provider-assertion",
      clientSecret: "synthetic-client-secret",
      accessToken: "synthetic-access-token",
      refreshToken: "synthetic-refresh-token",
      idToken: "synthetic-id-token",
      password: "synthetic-password",
      providerPayload: "synthetic-raw-provider-payload",
      openAiKey: "synthetic-openai-key",
    };
    const record = emittedRecord({
      req: { headers: {
        authorization: values.authorization,
        cookie: values.cookie,
        "x-api-key": values.apiKey,
        "x-webhook-signature": values.signature,
        "paypal-transmission-sig": values.signature,
        "paypal-auth-assertion": values.assertion,
      }, body: { clientSecret: values.clientSecret, access_token: values.accessToken, refreshToken: values.refreshToken, id_token: values.idToken, password: values.password, rawProviderPayload: values.providerPayload } },
      config: { OPENAI_API_KEY: values.openAiKey },
    });
    const encoded = JSON.stringify(record);
    for (const value of Object.values(values)) expect(encoded).not.toContain(value);
  });

  it("redacts nested credential-shaped diagnostic fields without removing safe correlation IDs", () => {
    const record = emittedRecord({
      requestId: "checkout-quote-synthetic-correlation",
      provider: { api_key: "synthetic-api-key", credentials: { token: "synthetic-token", secret: "synthetic-secret" }, providerPayload: "synthetic-payload" },
    });
    const encoded = JSON.stringify(record);
    expect(encoded).toContain("checkout-quote-synthetic-correlation");
    for (const value of ["synthetic-api-key", "synthetic-token", "synthetic-secret", "synthetic-payload"]) expect(encoded).not.toContain(value);
  });
});
