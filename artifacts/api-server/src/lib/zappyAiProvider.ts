import { z } from "zod";
import { isIP } from "node:net";
import { logger } from "./logger";

export class AiNotConfiguredError extends Error {
  constructor() { super("AI service not configured"); this.name = "AiNotConfiguredError"; }
}

let warnedMissingConfiguration = false;
function unavailable(): never {
  if (!warnedMissingConfiguration) {
    warnedMissingConfiguration = true;
    logger.warn("Zappy AI configuration unavailable; support chat will require CSR handoff");
  }
  throw new AiNotConfiguredError();
}

// Plain HTTP is allowed only on an explicitly configured private transport.
// Tailscale supplies encryption for tailnet addresses; public providers use TLS.
function privateHttpHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]" || host.endsWith(".ts.net")) return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  // Single-label MagicDNS / Compose service names (for example adi-core).
  return /^[a-z][a-z0-9-]*$/i.test(host);
}

export function loadZappyAiConfig(): { endpoint: string; model: string; apiKey?: string } {
  const base = process.env.ZAPPY_AI_BASE_URL?.trim();
  const model = process.env.ZAPPY_AI_MODEL?.trim();
  const key = process.env.ZAPPY_AI_API_KEY?.trim();
  // Zappy is deliberately ADI-only. An unavailable private gateway triggers
  // a human handoff; it must never leak a conversation to a paid/public model.
  if (!base || !model || !key || model.length > 200 || Array.from(model).some(char => char.charCodeAt(0) < 32) || /[\r\n]/.test(key)) return unavailable();
  let url: URL;
  try { url = new URL(base); } catch { return unavailable(); }
  if (url.username || url.password || url.search || url.hash ||
      !["http:", "https:"].includes(url.protocol) ||
      (url.protocol === "http:" && !privateHttpHost(url.hostname)) ||
      !url.pathname.replace(/\/+$/, "").endsWith("/v1")) return unavailable();
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
  return { endpoint: url.toString(), model, ...(key ? { apiKey: key } : {}) };
}

const completion = z.object({ choices: z.array(z.object({ message: z.object({
  role: z.literal("assistant"),
  content: z.string().max(32_000).nullable().optional(),
  tool_calls: z.array(z.object({
    id: z.string().min(1).max(200), type: z.literal("function"),
    function: z.object({ name: z.string().min(1).max(100), arguments: z.string().max(16_000) }),
  })).max(8).optional(),
}) })).min(1).max(4) });

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("AI provider returned an invalid completion");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 262_144) throw new Error("AI provider returned an invalid completion");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

export async function postChatCompletion(body: Record<string, unknown>): Promise<unknown> {
  const config = loadZappyAiConfig();
  try {
    const response = await fetch(config.endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
      // All callers use the operator-selected model; request data cannot select
      // a different model, provider, response stream or credential destination.
      body: JSON.stringify({ ...body, model: config.model, stream: false }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`AI API error: ${response.status}`);
    }
    const parsed = completion.safeParse(await readBoundedJson(response));
    if (!parsed.success) throw new Error("AI provider returned an invalid completion");
    return parsed.data;
  } catch (error) {
    // Provider/network exceptions can include URLs or credentials. Never attach
    // the original exception, response body or validation details to logs.
    if (error instanceof Error && (/^AI API error: \d{3}$/.test(error.message) || error.message === "AI provider returned an invalid completion")) throw error;
    // eslint-disable-next-line preserve-caught-error -- Provider errors may contain credentials; do not retain them.
    throw new Error("AI provider request failed");
  }
}

/** OpenAI-compatible SSE adapter. The caller owns the client disconnect
 * signal; neither a browser nor a model can choose the destination/model. */
export async function* streamChatCompletion(body: Record<string, unknown>, signal: AbortSignal): AsyncGenerator<string> {
  const config = loadZappyAiConfig();
  let response: Response;
  try {
    response = await fetch(config.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: { Accept: "text/event-stream", "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ ...body, model: config.model, stream: true }),
    });
  } catch { throw new Error("AI provider request failed"); }
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => undefined); throw new Error(`AI API error: ${response.status}`); }
  const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ""; let size = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength; if (size > 262_144) throw new Error("AI provider returned an invalid completion");
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split(/\r?\n/); pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim(); if (data === "[DONE]") return;
        let parsed: unknown; try { parsed = JSON.parse(data); } catch { throw new Error("AI provider returned an invalid completion"); }
        const content = (parsed as { choices?: Array<{ delta?: { content?: unknown } }> }).choices?.[0]?.delta?.content;
        if (typeof content === "string" && content) yield content;
      }
    }
    // Do not persist a partial answer if a gateway disconnects mid-stream.
    throw new Error("AI provider returned an incomplete completion");
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
