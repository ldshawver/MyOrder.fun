import { deliveryContactPhone } from "./deliveryContactPhone";
import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "./logger";

const UBER_AUTH_URL = "https://auth.uber.com/oauth/v2/token";
const UBER_API_BASE_URL = "https://api.uber.com";
const UBER_SCOPE = "eats.deliveries";

type UberToken = {
  accessToken: string;
  expiresAt: number;
};

const cachedTokens = new Map<string, UberToken>();

/** A decrypted server-only tenant configuration. Never send this type to HTTP responses. */
export type UberDirectRuntimeConfig = {
  tenantId: number;
  environment: "sandbox" | "production";
  customerId: string;
  clientId: string;
  clientSecret: string;
};

export type UberAddress = {
  street_address: string[];
  city?: string;
  state?: string;
  zip_code?: string;
  country: string;
};

export type UberManifestItem = {
  name: string;
  quantity: number;
  price?: number;
  size?: "small" | "medium" | "large" | "xlarge";
  replacement_type?: "contact_customer" | "remove_item" | "customer_choice";
  sku?: string;
  special_instructions?: string;
};

export type UberQuotePayload = {
  pickup_address: string;
  dropoff_address: string;
  pickup_latitude: number;
  pickup_longitude: number;
  pickup_ready_dt: string;
  pickup_deadline_dt: string;
  dropoff_ready_dt: string;
  dropoff_deadline_dt: string;
  pickup_phone_number: string;
  dropoff_phone_number: string;
  manifest_total_value: number;
  external_store_id: string;
};

export function formatUberAddress(address: UberAddress): string {
  return [...address.street_address, address.city, `${address.state} ${address.zip_code}`, address.country]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(", ");
}

export type UberDeliveryQuote = {
  kind?: string;
  id: string;
  created?: string;
  expires?: string;
  fee?: number;
  currency_type?: string;
  dropoff_eta?: string;
  duration?: number;
  pickup_duration?: number;
  dropoff_deadline?: string;
  pickup_action?: string;
  manifest_items?: UberManifestItem[];
};

export class UberDirectConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UberDirectConfigError";
  }
}

/** A customer-correctable address error. Configuration errors deliberately use
 * a different type so routes never report a malformed customer address as an
 * unavailable provider configuration. */
export class UberAddressValidationError extends UberDirectConfigError {
  constructor(message: string) {
    super(message);
    this.name = "UberAddressValidationError";
  }
}

export class UberDirectApiError extends Error {
  public readonly status: number;
  public readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "UberDirectApiError";
    this.status = status;
    this.code = code;
  }
}

function envValue(...keys: string[]): string | null {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return null;
}

export function hasUberDirectConfig(): boolean {
  return Boolean(
    envValue("UBER_CLIENT_ID", "Uber_Client_ID") &&
    envValue("UBER_CLIENT_SECRET", "UBER_CLIENT_SECRET_KEY", "Uber_Client_secret") &&
    envValue("UBER_CUSTOMER_ID", "Uber_Customer_ID"),
  );
}

export function hasUberDirectWebhookConfig(): boolean {
  return Boolean(envValue("UBER_DIRECT_WEBHOOK_SIGNING_KEY"));
}

export function verifyUberWebhookSignature(rawBody: Buffer, suppliedSignature: string | undefined): boolean {
  const signingKey = envValue("UBER_DIRECT_WEBHOOK_SIGNING_KEY");
  return verifyUberWebhookSignatureForSecret(rawBody, suppliedSignature, signingKey);
}

export function verifyUberWebhookSignatureForSecret(rawBody: Buffer, suppliedSignature: string | undefined, signingKey: string | null): boolean {
  if (!signingKey || !suppliedSignature || !/^[a-f0-9]{64}$/i.test(suppliedSignature)) return false;
  const expected = createHmac("sha256", signingKey).update(rawBody).digest("hex");
  const expectedBytes = Buffer.from(expected, "hex");
  const suppliedBytes = Buffer.from(suppliedSignature, "hex");
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

export function getConfiguredPickupAddress(): string | null {
  return envValue("UBER_PICKUP_ADDRESS", "Uber_Pickup_Address");
}

export function getUberPickupAction(): "default" | "pick_pack_pay" {
  const action = envValue("UBER_PICKUP_ACTION", "Uber_Pickup_Action");
  return action === "default" ? "default" : "pick_pack_pay";
}

export function isUberDirectDispatchEnabled(): boolean {
  return envValue("UBER_DIRECT_DISPATCH_ENABLED") === "true";
}

export function getUberPickupContact(): { name: string; phone: string } | null {
  const name = envValue("UBER_PICKUP_NAME");
  const phone = envValue("UBER_PICKUP_PHONE");
  return name && phone ? { name, phone } : null;
}

export function normalizeUberAddress(value: string | UberAddress): UberAddress {
  if (typeof value !== "string") {
    const candidate = value as Record<string, unknown>;
    const allowed = new Set(["street_address", "city", "state", "zip_code", "country"]);
    if (Object.keys(candidate).some(key => !allowed.has(key))) throw new UberDirectConfigError("A valid delivery address is required for Uber Direct.");
    return validateUberAddress({
      street_address: Array.isArray(value.street_address) ? value.street_address.map(String) : [String(value.street_address ?? "")],
      city: value.city,
      state: value.state,
      zip_code: value.zip_code,
      country: value.country || "US",
    });
  }

  const trimmed = value.trim().replace(/\u00a0/g, " ");
// eslint-disable-next-line no-control-regex -- reject ASCII control bytes in user supplied addresses
  if (!trimmed || trimmed.length > 300 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(trimmed)) throw new UberAddressValidationError("Enter a delivery address in the format: 123 Main St, Sacramento, CA 95814.");

  if (trimmed.startsWith("{")) {
    let parsed: Partial<UberAddress> | null;
    try { parsed = JSON.parse(trimmed) as Partial<UberAddress> | null; }
    catch { throw new UberAddressValidationError("Enter a delivery address in the format: 123 Main St, Sacramento, CA 95814."); }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.street_address) || Object.keys(parsed).some(key => !["street_address", "city", "state", "zip_code", "country"].includes(key))) {
      throw new UberAddressValidationError("Enter a delivery address in the format: 123 Main St, Sacramento, CA 95814.");
    }
    return validateUberAddress({
      street_address: parsed.street_address.map(String),
      city: parsed.city ? String(parsed.city) : undefined,
      state: parsed.state ? String(parsed.state) : undefined,
      zip_code: parsed.zip_code ? String(parsed.zip_code) : undefined,
      country: parsed.country ? String(parsed.country) : "US",
    });
  }

  const pieces = trimmed.split(",").map(piece => piece.trim()).filter(Boolean);
  if (pieces.length < 3) {
    throw new UberAddressValidationError("Add commas after the street address and city. Example: 123 Main St, Sacramento, CA 95814.");
  }
  const last = pieces.pop()!;
  const stateOnly = last.match(/^([A-Za-z]{2,})$/);
  if (stateOnly) {
    throw new UberAddressValidationError("Enter the ZIP code after the state abbreviation, for example CA 95814.");
  }
  const stateZip = last.match(/^([A-Za-z]{2,})\s+(.+)$/);
  if (!stateZip) {
    throw new UberAddressValidationError("Enter the ZIP code after the state abbreviation, for example CA 95814.");
  }
  if (!/^[A-Za-z]{2}$/.test(stateZip[1])) {
    throw new UberAddressValidationError("Abbreviate the state, for example CA.");
  }
  if (!/^\d{5}(?:-\d{4})?$/.test(stateZip[2].trim())) {
    throw new UberAddressValidationError("Enter the ZIP code after the state abbreviation, for example CA 95814.");
  }
  return validateUberAddress({ street_address: pieces.slice(0, -1), city: pieces.at(-1), state: stateZip[1], zip_code: stateZip[2], country: "US" });
}

function validateUberAddress(value: UberAddress): UberAddress {
  const clean = (entry: unknown) => typeof entry === "string" ? entry.trim().replace(/\u00a0/g, " ") : "";
  const street = value.street_address.map(clean).filter(Boolean);
  const city = clean(value.city);
  const state = clean(value.state);
  const zip = clean(value.zip_code);
  const country = clean(value.country).toUpperCase();
  const all = [...street, city, state, zip, country];
// eslint-disable-next-line no-control-regex -- reject ASCII control bytes in user supplied addresses
  if (!street.length || street.length > 2 || !city || !state || !zip || !/^[A-Z]{2}$/.test(country) || all.some(entry => entry.length > 120 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(entry))) {
    throw new UberDirectConfigError("A complete, valid delivery address is required for Uber Direct.");
  }
  return { street_address: street, city, state, zip_code: zip, country };
}

export class UberPhoneValidationError extends UberDirectConfigError {
  constructor(public readonly field: "pickup" | "dropoff") {
    super(field === "dropoff"
      ? "Enter a valid delivery contact phone number (10 US digits or +country code)."
      : "The store's Uber Courier pickup contact phone is missing or invalid. Please contact the store.");
    this.name = "UberPhoneValidationError";
  }
}

export function normalizeUberPhone(value: unknown, field: "pickup" | "dropoff" = "dropoff", country = "US"): string {
  const normalized = deliveryContactPhone(value, country);
  if (!normalized) throw new UberPhoneValidationError(field);
  return normalized;
}

export function buildUberQuotePayload(input: {
  pickupAddress: string | UberAddress;
  dropoffAddress: string | UberAddress;
  pickupLatitude: number;
  pickupLongitude: number;
  pickupReadyAt: Date;
  pickupDeadlineAt: Date;
  dropoffReadyAt: Date;
  dropoffDeadlineAt: Date;
  pickupPhoneNumber: string;
  dropoffPhoneNumber: string;
  manifestTotalValue: number;
  externalStoreId: string;
}): UberQuotePayload {
  const dates = [input.pickupReadyAt, input.pickupDeadlineAt, input.dropoffReadyAt, input.dropoffDeadlineAt];
  if (dates.some(value => !(value instanceof Date) || Number.isNaN(value.getTime()))
    || !(input.pickupReadyAt < input.pickupDeadlineAt)
    || !(input.pickupDeadlineAt <= input.dropoffReadyAt)
    || !(input.dropoffReadyAt < input.dropoffDeadlineAt)) throw new UberDirectConfigError("Uber Direct quote time windows are invalid.");
  if (!Number.isFinite(input.pickupLatitude) || input.pickupLatitude < -90 || input.pickupLatitude > 90
    || !Number.isFinite(input.pickupLongitude) || input.pickupLongitude < -180 || input.pickupLongitude > 180) throw new UberDirectConfigError("Uber Direct pickup coordinates are invalid.");
  if (!Number.isSafeInteger(input.manifestTotalValue) || input.manifestTotalValue < 0) throw new UberDirectConfigError("Uber Direct manifest value is invalid.");
  const externalStoreId = input.externalStoreId.trim();
// eslint-disable-next-line no-control-regex -- reject ASCII control bytes in the saved provider identifier
  if (!externalStoreId || externalStoreId.length > 200 || /[\u0000-\u001f\u007f]/.test(externalStoreId)) throw new UberDirectConfigError("Uber Direct external store ID is invalid.");
  const pickupAddress = normalizeUberAddress(input.pickupAddress);
  const dropoffAddress = normalizeUberAddress(input.dropoffAddress);
  return {
    pickup_address: formatUberAddress(pickupAddress),
    dropoff_address: formatUberAddress(dropoffAddress),
    pickup_latitude: input.pickupLatitude,
    pickup_longitude: input.pickupLongitude,
    pickup_ready_dt: input.pickupReadyAt.toISOString(),
    pickup_deadline_dt: input.pickupDeadlineAt.toISOString(),
    dropoff_ready_dt: input.dropoffReadyAt.toISOString(),
    dropoff_deadline_dt: input.dropoffDeadlineAt.toISOString(),
    pickup_phone_number: normalizeUberPhone(input.pickupPhoneNumber, "pickup", pickupAddress.country),
    dropoff_phone_number: normalizeUberPhone(input.dropoffPhoneNumber, "dropoff", dropoffAddress.country),
    manifest_total_value: input.manifestTotalValue,
    external_store_id: externalStoreId,
  };
}

async function parseUberResponse(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export async function getUberAccessToken(config: UberDirectRuntimeConfig): Promise<string> {
  const now = Date.now();
  const cacheKey = `${config.tenantId}:${config.environment}:${config.clientId}`;
  const cachedToken = cachedTokens.get(cacheKey);
  if (cachedToken && cachedToken.expiresAt - 60_000 > now) {
    return cachedToken.accessToken;
  }

  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: "client_credentials",
    scope: UBER_SCOPE,
  });

  let res: Response;
  try { res = await fetch(UBER_AUTH_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct authentication is unavailable.", "oauth_unavailable"); }
  const data = await parseUberResponse(res) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !data?.access_token) {
    const code = null; // Provider text is untrusted, even when it looks like a token.
    logger.warn({ status: res.status, code }, "Uber Direct authentication failed");
    throw new UberDirectApiError(res.status, "Uber Direct authentication failed.", code);
  }

  cachedTokens.set(cacheKey, {
    accessToken: data.access_token,
    expiresAt: now + Math.max(60, data.expires_in ?? 3600) * 1000,
  });
  return data.access_token;
}

export async function createUberDeliveryQuote(input: {
  pickupAddress: string | UberAddress;
  dropoffAddress: string | UberAddress;
  pickupLatitude: number;
  pickupLongitude: number;
  pickupReadyAt: Date;
  pickupDeadlineAt: Date;
  dropoffReadyAt: Date;
  dropoffDeadlineAt: Date;
  pickupPhoneNumber: string;
  dropoffPhoneNumber: string;
  manifestTotalValue: number;
  externalStoreId: string;
}, config: UberDirectRuntimeConfig): Promise<UberDeliveryQuote> {
  const payload = buildUberQuotePayload(input);
  const token = await getUberAccessToken(config);

  let res: Response;
  try { res = await fetch(`${UBER_API_BASE_URL}/v1/customers/${encodeURIComponent(config.customerId)}/delivery_quotes`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct quote service is unavailable.", "quote_unavailable"); }
  const data = await parseUberResponse(res);
  if (!res.ok) {
    const code = null;
    logger.warn({ status: res.status, code }, "Uber Direct quote creation failed");
    throw new UberDirectApiError(res.status, "Uber Direct quote creation failed.", code);
  }
  return data as UberDeliveryQuote;
}

export type UberDelivery = {
  id: string; status?: string; external_id?: string; quote_id?: string;
  tracking_url?: unknown;
  courier?: { name?: unknown; vehicle_type?: unknown } | null;
};

export type UberCourierDetails = { name: string | null; vehicle: string | null; trackingUrl: string | null };

export function projectUberCourierDetails(delivery: UberDelivery): UberCourierDetails {
  const toLabel = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 100) || null : null;
  let trackingUrl: string | null = null;
  if (typeof delivery.tracking_url === "string") {
    try {
      const url = new URL(delivery.tracking_url);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        /(^|\.)(uber|ubereats)\.com$/i.test(url.hostname)) trackingUrl = url.href;
    } catch { /* Ignore an invalid provider link. */ }
  }
  return { name: toLabel(delivery.courier?.name), vehicle: toLabel(delivery.courier?.vehicle_type), trackingUrl };
}

export async function listUberDeliveries(config: UberDirectRuntimeConfig, limit = 100, offset = 0): Promise<{ deliveries: Array<UberDelivery & { external_id?: string; quote_id?: string }>; hasMore: boolean }> {
  const token = await getUberAccessToken(config);
  const url = `${UBER_API_BASE_URL}/v1/customers/${encodeURIComponent(config.customerId)}/deliveries?limit=${Math.min(100, limit)}&offset=${offset}`;
  let res: Response;
  try { res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct delivery lookup is unavailable.", "lookup_unavailable"); }
  const data = await parseUberResponse(res);
  if (!res.ok || !data || typeof data !== "object") throw new UberDirectApiError(res.status, "Uber Direct delivery lookup failed.", "lookup_failed");
  const result = data as { data?: unknown; deliveries?: unknown; next_href?: string };
  const deliveries = Array.isArray(result.data) ? result.data : Array.isArray(result.deliveries) ? result.deliveries : [];
  if (!Array.isArray(result.data) && !Array.isArray(result.deliveries)) throw new UberDirectApiError(502, "Uber Direct delivery lookup was malformed.", "lookup_malformed");
  return { deliveries: deliveries as Array<UberDelivery & { external_id?: string; quote_id?: string }>, hasMore: Boolean(result.next_href) };
}

export async function cancelUberDelivery(providerDeliveryId: string, config: UberDirectRuntimeConfig): Promise<UberDelivery> {
  const token = await getUberAccessToken(config);
  let res: Response;
  try { res = await fetch(`${UBER_API_BASE_URL}/v1/customers/${encodeURIComponent(config.customerId)}/deliveries/${encodeURIComponent(providerDeliveryId)}/cancel`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct cancellation requires reconciliation.", "cancel_ambiguous"); }
  const data = await parseUberResponse(res);
  if (!res.ok || !data || typeof data !== "object" || typeof (data as { id?: unknown }).id !== "string" || !(data as { id: string }).id.trim()) throw new UberDirectApiError(res.status, "Uber Direct cancellation requires reconciliation.", "cancel_failed");
  return data as UberDelivery;
}

export async function getUberDelivery(providerDeliveryId: string, config: UberDirectRuntimeConfig): Promise<UberDelivery & { external_id?: string; quote_id?: string }> {
  const token = await getUberAccessToken(config);
  let res: Response;
  try { res = await fetch(`${UBER_API_BASE_URL}/v1/customers/${encodeURIComponent(config.customerId)}/deliveries/${encodeURIComponent(providerDeliveryId)}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct delivery lookup is unavailable.", "lookup_unavailable"); }
  const data = await parseUberResponse(res);
  if (!res.ok || !data || typeof data !== "object" || typeof (data as { id?: unknown }).id !== "string" || !(data as { id: string }).id.trim()) throw new UberDirectApiError(res.status, "Uber Direct delivery lookup failed.", "lookup_failed");
  return data as UberDelivery & { external_id?: string; quote_id?: string };
}

export async function createUberDelivery(input: {
  quoteId: string;
  externalOrderReference: string;
  pickupAddress: UberAddress;
  pickupName: string;
  pickupPhoneNumber: string;
  dropoffAddress: UberAddress;
  dropoffName: string;
  dropoffPhoneNumber: string;
  manifestItems: UberManifestItem[];
  pickupAction?: "default" | "pick_pack_pay";
}, config: UberDirectRuntimeConfig): Promise<UberDelivery> {
  const payload = {
    quote_id: input.quoteId,
    external_id: input.externalOrderReference,
    pickup_name: input.pickupName,
    pickup_address: JSON.stringify(input.pickupAddress),
    pickup_phone_number: normalizeUberPhone(input.pickupPhoneNumber, "pickup", input.pickupAddress.country),
    dropoff_name: input.dropoffName,
    dropoff_address: JSON.stringify(input.dropoffAddress),
    dropoff_phone_number: normalizeUberPhone(input.dropoffPhoneNumber, "dropoff", input.dropoffAddress.country),
    manifest_items: input.manifestItems,
    pickup_action: input.pickupAction ?? getUberPickupAction(),
  };
  const token = await getUberAccessToken(config);
  let res: Response;
  try { res = await fetch(`${UBER_API_BASE_URL}/v1/customers/${encodeURIComponent(config.customerId)}/deliveries`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": input.externalOrderReference }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000) }); }
  catch { throw new UberDirectApiError(502, "Uber Direct delivery service is unavailable.", "delivery_unavailable"); }
  const data = await parseUberResponse(res);
  if (!res.ok || !data || typeof data !== "object" || typeof (data as { id?: unknown }).id !== "string" || !(data as { id: string }).id.trim()) {
    const code = null;
    logger.warn({ status: res.status, code }, "Uber Direct delivery creation failed");
    throw new UberDirectApiError(res.status || 502, "Uber Direct delivery creation failed.", code);
  }
  const created = data as UberDelivery;
  if ((created.external_id && created.external_id !== input.externalOrderReference)
    || (created.quote_id && created.quote_id !== input.quoteId)) {
    throw new UberDirectApiError(502, "Uber Direct delivery identity requires reconciliation.", "delivery_identity_mismatch");
  }
  return data as UberDelivery;
}
