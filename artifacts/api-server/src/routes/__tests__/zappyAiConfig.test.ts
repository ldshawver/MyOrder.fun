import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../lib/logger", () => ({ logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
import { AiNotConfiguredError, loadZappyAiConfig, postChatCompletion, streamChatCompletion } from "../../lib/zappyAiProvider";

const repo = resolve(__dirname, "../../../../..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");
const FAKE_KEY = "sk-test-staging-0000000000000000";
const answer = { choices: [{ message: { role: "assistant", content: "Synthetic reply" } }] };

describe("Zappy provider configuration and isolation", () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    for (const name of ["OPENAI_API_KEY", "ZAPPY_AI_BASE_URL", "ZAPPY_AI_MODEL", "ZAPPY_AI_API_KEY"]) vi.stubEnv(name, "");
    fetchSpy.mockReset(); vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  function adi() {
    vi.stubEnv("ZAPPY_AI_BASE_URL", "http://adi-core:11434/v1/");
    vi.stubEnv("ZAPPY_AI_MODEL", "synthetic-tool-model");
    vi.stubEnv("ZAPPY_AI_API_KEY", "synthetic-adi-key");
  }

  it("fails safely without a configured provider and warns only once", async () => {
    for (const value of [undefined, "", "   "]) {
      vi.stubEnv("OPENAI_API_KEY", value);
      expect(() => loadZappyAiConfig()).toThrow(AiNotConfiguredError);
      await expect(postChatCompletion({})).rejects.toBeInstanceOf(AiNotConfiguredError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/sk-/);
  });

  it("never uses a legacy OpenAI credential when ADI is absent", async () => {
    vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    await expect(postChatCompletion({ messages: [] })).rejects.toBeInstanceOf(AiNotConfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uses the explicit ADI model and never forwards the legacy key", async () => {
    adi(); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(answer)));
    await postChatCompletion({ model: "untrusted-model", stream: true, messages: [] });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("http://adi-core:11434/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer synthetic-adi-key");
    expect(JSON.stringify(init)).not.toContain(FAKE_KEY);
    expect(JSON.parse(init.body)).toMatchObject({ model: "synthetic-tool-model", stream: false });
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends only the dedicated key to a configured authenticated provider", async () => {
    adi(); vi.stubEnv("ZAPPY_AI_BASE_URL", "https://adi.example.test/api/v1");
    vi.stubEnv("ZAPPY_AI_API_KEY", "synthetic-adi-key"); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(answer)));
    await postChatCompletion({ messages: [] });
    expect(fetchSpy.mock.calls[0][0]).toBe("https://adi.example.test/api/v1/chat/completions");
    expect(fetchSpy.mock.calls[0][1].headers.Authorization).toBe("Bearer synthetic-adi-key");
    expect(fetchSpy.mock.calls[0][1].body).not.toMatch(/synthetic-adi-key|sk-/);
  });

  it.each(["http://100.100.41.116:11434/v1", "http://adi-core.tail79d567.ts.net:11434/v1", "http://127.0.0.1:11434/v1", "http://192.168.1.2:11434/v1"])("accepts private transport %s", base => {
    adi(); vi.stubEnv("ZAPPY_AI_BASE_URL", base);
    expect(loadZappyAiConfig().endpoint).toBe(`${base}/chat/completions`);
  });

  it.each(["file:///tmp/v1", "http://public.example.com/v1", "http://169.254.169.254/v1", "https://user:secret@example.com/v1", "https://example.com/v1?key=secret", "https://example.com/v1#fragment", "https://example.com/chat/completions", "not-a-url"])("rejects invalid configuration without a request: %s", async base => {
    adi(); vi.stubEnv("ZAPPY_AI_BASE_URL", base); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    await expect(postChatCompletion({})).rejects.toThrow("AI service not configured");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["ZAPPY_AI_BASE_URL", "ZAPPY_AI_MODEL", "ZAPPY_AI_API_KEY"])("partial %s cannot silently select OpenAI", async name => {
    vi.stubEnv(name, "some-value"); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    await expect(postChatCompletion({})).rejects.toThrow(AiNotConfiguredError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("bounds a provider timeout and does not try another provider", async () => {
    adi(); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    fetchSpy.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error(`Timeout ${FAKE_KEY}`)), { once: true });
    }));
    try {
      const pending = postChatCompletion({}).catch(error => error as Error);
      expect(deadline).toHaveBeenCalledWith(30_000);
      controller.abort();
      expect((await pending).message).toBe("AI provider request failed");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally { deadline.mockRestore(); }
  });

  it("provider failures expose only status and never retry OpenAI", async () => {
    adi(); vi.stubEnv("OPENAI_API_KEY", FAKE_KEY);
    fetchSpy.mockResolvedValue(new Response(`Incorrect API key: ${FAKE_KEY}`, { status: 401 }));
    await expect(postChatCompletion({})).rejects.toThrow("AI API error: 401");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("redacts network exceptions", async () => {
    adi(); fetchSpy.mockRejectedValue(new Error(`connection failed: ${FAKE_KEY}`));
    await expect(postChatCompletion({})).rejects.toThrow("AI provider request failed");
  });

  it.each([{}, { choices: [] }, { choices: [{ message: { role: "system", content: "bad" } }] }, { choices: [{ message: { role: "assistant", tool_calls: [{ function: { name: "add_to_cart", arguments: {} } }] } }] }])("rejects incompatible provider completions", async payload => {
    adi(); fetchSpy.mockResolvedValue(new Response(JSON.stringify(payload)));
    await expect(postChatCompletion({})).rejects.toThrow("AI provider returned an invalid completion");
  });

  it("bounds response bytes even for a missing/misleading content-length", async () => {
    adi(); fetchSpy.mockResolvedValue(new Response(" ".repeat(262_145), { headers: { "Content-Length": "1" } }));
    await expect(postChatCompletion({})).rejects.toThrow("AI provider returned an invalid completion");
  });

  it("preserves tool calls for the existing authorization and cart-confirmation layer", async () => {
    adi(); const message = { role: "assistant", content: null, tool_calls: [{ id: "test-call", type: "function", function: { name: "get_my_order", arguments: '{"orderId":100}' } }] };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message }] })));
    expect(await postChatCompletion({ tools: [] })).toEqual({ choices: [{ message }] });
  });

  it("rejects a truncated SSE stream and uses a bounded combined signal", async () => {
    adi();
    const incomplete = 'data: {"choices":[{"delta":{"content":"Incomplete reply"}}]}\n\n';
    fetchSpy.mockResolvedValue(new Response(incomplete, { headers: { "Content-Type": "text/event-stream" } }));
    const signal = new AbortController().signal;
    await expect((async () => { for await (const chunk of streamChatCompletion({ messages: [] }, signal)) { expect(chunk).toBe("Incomplete reply"); } })()).rejects.toThrow("AI provider returned an incomplete completion");
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(fetchSpy.mock.calls[0][1].signal).not.toBe(signal);
  });

  it("streams only bounded OpenAI-compatible SSE deltas from the configured ADI gateway", async () => {
    adi();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\ndata: {"choices":[{"delta":{"content":"there"}}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    } });
    fetchSpy.mockResolvedValue(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
    const chunks: string[] = [];
    for await (const chunk of streamChatCompletion({ messages: [] }, new AbortController().signal)) chunks.push(chunk);
    expect(chunks).toEqual(["Hello ", "there"]);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ model: "synthetic-tool-model", stream: true });
  });
});

describe("Zappy server-only provider wiring", () => {
  it.each(["deploy/docker-compose.yml", "deploy/docker-compose.dev.yml", "deploy/docker-compose.staging.yml"])("passes provider settings only to the API: %s", filename => {
    const source = read(filename);
    for (const name of ["ZAPPY_AI_BASE_URL", "ZAPPY_AI_MODEL", "ZAPPY_AI_API_KEY"]) {
      expect(source).toContain(`      ${name}: \u0024{${name}:-}`);
      expect(source.match(new RegExp(name, "g"))).toHaveLength(2);
    }
    if (filename === "deploy/docker-compose.yml") {
      expect(source).toContain("NODE_EXTRA_CA_CERTS: ${ZAPPY_AI_CA_CERT_PATH:-}");
      expect(source).toContain("${ZAPPY_AI_CA_CERT_HOST_PATH:-/dev/null}:/run/secrets/zappy-ai-ca.crt:ro");
    }
    const platform = source.slice(source.indexOf("\n  platform:"), source.indexOf("\n  nginx:"));
    expect(platform).not.toMatch(/OPENAI|ZAPPY_AI/);
  });

  it("keeps provider settings and keys out of browser code and platform image", () => {
    expect(read("deploy/Dockerfile.platform")).not.toMatch(/OPENAI|ZAPPY_AI/);
    const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? (f === "node_modules" || f === "dist" ? [] : walk(p)) : [p];
    });
    expect(walk(join(repo, "artifacts/platform/src")).filter(f => /\.(ts|tsx|js|jsx)$/.test(f)).filter(f => /OPENAI_API_KEY|ZAPPY_AI_|VITE_OPENAI|api\.openai\.com/.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  it("uses the shared adapter for every completion and retains the source header", () => {
    const source = read("artifacts/api-server/src/routes/ai.ts");
    expect(source).not.toMatch(/gpt-4o-mini|api\.openai\.com|process\.env\.OPENAI_API_KEY/);
    expect(source.match(/await postChatCompletion\(/g)).toHaveLength(2);
    expect(source).toContain('res.setHeader(ZAPPY_SOURCE_HEADER, aiSource)');
  });
});
