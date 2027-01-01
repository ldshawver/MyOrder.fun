// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { StaffSupportInbox } from "../zappy-support-chat";

vi.mock("@clerk/react", () => ({
  useAuth: () => ({ sessionId: "staff", orgId: "store", getToken: async () => "fixture" }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows the matching order chat and lets staff claim and reply inline", async () => {
  const relevant = { id: "matching-thread", orderId: 12, state: "queued", subject: "order" };
  const other = { id: "other-thread", orderId: 13, state: "queued", subject: "order" };
  const messages = [{ id: 1, sender: "customer", body: "Can I pick up my order now?" }];
  let claimed = false;
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/claim")) claimed = true;
    if (url.endsWith("/messages")) {
      const body = JSON.parse(String(options?.body)).body as string;
      messages.push({ id: 2, sender: "staff", body });
    }
    return new Response(JSON.stringify(url.endsWith("/staff")
      ? { threads: [{ ...relevant, state: claimed ? "claimed" : "queued" }, other] }
      : { thread: { ...relevant, state: "claimed" }, messages }));
  });
  vi.stubGlobal("fetch", fetch);

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><StaffSupportInbox orderId={12} /></QueryClientProvider>));
    await vi.waitFor(() => expect(container.textContent).toContain("Order #12"));
    expect(container.textContent).not.toContain("Order #13");
    const claim = [...container.querySelectorAll("button")].find(button => button.textContent === "Claim");
    await act(async () => claim!.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Can I pick up my order now?"));
    const input = container.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Yes, it’s ready.");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(container.textContent).toContain("Yes, it’s ready."));
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/matching-thread/messages"))).toBe(true);
    const teach=[...container.querySelectorAll("button")].find(button=>button.textContent==="Teach Zappy");
    await act(async()=>teach!.click());
    expect(container.textContent).toContain("Submit for review");
    expect(container.querySelector("textarea")?.value).toBe("");
    expect([...container.querySelectorAll("button")].find(b=>b.textContent==="Submit for review")?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});
