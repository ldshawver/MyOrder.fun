import pino from "pino";

const isProduction = process.env.NODE_ENV === "production";

// Keep this list explicit: diagnostics need useful identifiers, but never raw
// credentials or provider payloads. The wildcard entries cover structured
// logger fields while the req paths cover normal HTTP request logging.
export const LOG_REDACTION_PATHS: string[] = [
  "req.headers.authorization",
  "req.headers.Authorization",
  "req.headers.cookie",
  "req.headers.Cookie",
  "req.headers['x-api-key']",
  "req.headers['x-webhook-signature']",
  "req.headers['paypal-transmission-sig']",
  "req.headers['paypal-auth-assertion']",
  "res.headers['set-cookie']",
  "req.body.client_secret",
  "req.body.clientSecret",
  "req.body.access_token",
  "req.body.accessToken",
  "req.body.refresh_token",
  "req.body.refreshToken",
  "req.body.id_token",
  "req.body.idToken",
  "req.body.password",
  "req.body.contactPhone",
  "req.body.supportPhone",
  "req.body.pickup_phone_number",
  "req.body.dropoff_phone_number",
  "req.body.providerPayload",
  "req.body.rawProviderPayload",
  "*.headers.authorization",
  "*.headers.Authorization",
  "*.headers.cookie",
  "*.headers.Cookie",
  "*.headers['x-api-key']",
  "*.headers['x-webhook-signature']",
  "*.apiKey",
  "*.api_key",
  "*.accessToken",
  "*.access_token",
  "*.refreshToken",
  "*.refresh_token",
  "*.idToken",
  "*.id_token",
  "*.clientSecret",
  "*.client_secret",
  "*.password",
  "*.providerPayload",
  "*.rawProviderPayload",
  "*.OPENAI_API_KEY",
  "*.token",
  "*.secret",
  "*.credentials.*",
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: LOG_REDACTION_PATHS,
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
