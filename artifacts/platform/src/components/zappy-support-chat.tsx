import { useCallback, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

type Context = { subject: "general" | "checkout" } | { subject: "order"; orderId: number };
type Thread = { id: string; state: "AI_ACTIVE" | "WAITING_FOR_CSR" | "CSR_ACTIVE" | "RESOLVED"; subject: Context["subject"]; orderId: number | null; escalationReason?: string | null };
type Message = { id: number; sender: "customer" | "assistant" | "staff"; body: string };
type Conversation = { thread: Thread | null; messages: Message[] };

const descriptions = { general: "General question", checkout: "Checkout question", order: "Order question" };
const speakers = { customer: "Customer", assistant: "Zappy", staff: "CSR" };

function useSupportRequest() {
  const { getToken, sessionId, orgId } = useAuth();
  const request = useCallback(async <T,>(path: string, body?: object, signal?: AbortSignal): Promise<T> => {
    const token = await getToken();
    if (!token) throw new Error("Sign in again to use chat.");
    const response = await fetch(`/api/support-chat${path}`, {
      signal,
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      if (response.status === 409) throw new Error("This conversation changed. Refresh the chat and try again.");
      if (response.status === 429) throw new Error("Too many chat actions. Try again shortly.");
      if (response.status === 401 || response.status === 403) throw new Error("Your session does not currently have chat access.");
      throw new Error("Chat is temporarily unavailable. Try again.");
    }
    return response.json() as Promise<T>;
  }, [getToken]);
  const stream = useCallback(async <T,>(path: string, body: object): Promise<T> => {
    const token = await getToken(); if (!token) throw new Error("Sign in again to use chat.");
    const response = await fetch(`/api/support-chat${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(body) });
    if (!response.ok || !response.body) throw new Error("Chat is temporarily unavailable. Try again.");
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ""; let conversation: T | undefined;
    try { while (true) { const next = await reader.read(); if (next.done) break; pending += decoder.decode(next.value, { stream: true }); const frames = pending.split("\n\n"); pending = frames.pop() ?? ""; for (const frame of frames) { const data = frame.split("\n").find(line => line.startsWith("data:"))?.slice(5).trim(); if (data) { const parsed = JSON.parse(data) as unknown; if (frame.startsWith("event: conversation")) conversation = parsed as T; } } } }
    finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    if (!conversation) throw new Error("Chat stream ended before confirmation."); return conversation;
  }, [getToken]);
  return { request, stream, sessionId, orgId };
}

function MessageList({ messages }: { messages: Message[] }) {
  return (
    <ol className="max-h-64 space-y-2 overflow-y-auto" aria-label="Conversation">
      {messages.map(message => (
        <li key={message.id} className="rounded-lg border px-3 py-2">
          <p className="text-xs font-semibold text-muted-foreground">{speakers[message.sender]}</p>
          <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
        </li>
      ))}
    </ol>
  );
}

function Composer({ pending, onSend }: { pending: boolean; onSend: (message: { requestId: string; body: string }) => Promise<unknown> }) {
  const [text, setText] = useState("");
  const [error, setError] = useState(false);
  const attempt = useRef<{ requestId: string; body: string } | null>(null);
  return (
    <form className="space-y-2" onSubmit={event => {
      event.preventDefault();
      const body = text.trim();
      if (!body || pending) return;
      const message = attempt.current?.body === body ? attempt.current : { body, requestId: crypto.randomUUID() };
      attempt.current = message;
      setError(false);
      void onSend(message).then(() => {
        setText("");
        attempt.current = null;
      }).catch(() => setError(true));
    }}>
      <div className="flex gap-2">
        <Input aria-label="Message" value={text} maxLength={2000} disabled={pending}
          placeholder="Type a message" onChange={event => setText(event.target.value)} />
        <Button type="submit" disabled={pending || !text.trim()}>{pending ? "Sending…" : "Send"}</Button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">Couldn’t confirm delivery. Try Send again.</p>}
    </form>
  );
}

export function CustomerSupportChat({ context }: { context: Context }) {
  const [open, setOpen] = useState(false);
  const { request, stream, sessionId, orgId } = useSupportRequest();
  const client = useQueryClient();
  const query = new URLSearchParams({ subject: context.subject });
  if (context.subject === "order") query.set("orderId", String(context.orderId));
  const key = ["support-chat", sessionId, orgId, "customer", query.toString()];
  const conversation = useQuery({
    queryKey: key,
    enabled: open && !!sessionId,
    queryFn: ({ signal }) => request<Conversation>(`/customer?${query}`, undefined, signal),
    refetchInterval: 3500,
  });
  const thread = conversation.data?.thread;
  async function ensureThread() {
    if (thread && thread.state !== "RESOLVED") return thread.id;
    const result = await request<{ thread: Thread }>("/customer", context);
    return result.thread.id;
  }
  const send = useMutation({
    mutationFn: async (message: { requestId: string; body: string }) =>
      stream<Conversation>(`/customer/${await ensureThread()}/messages/stream`, message),
    onSuccess: async data => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, data);
    },
  });
  const handoff = useMutation({
    mutationFn: async () => request(`/customer/${await ensureThread()}/handoff`, {}),
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button type="button" variant="outline">Chat with Zappy</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Zappy support</DialogTitle>
          <DialogDescription>{descriptions[context.subject]}. Keep passwords and payment details out of chat.</DialogDescription>
        </DialogHeader>
        {conversation.isError && <p role="alert">Couldn’t load this chat. Try again shortly.</p>}
        {conversation.isPending && <p role="status">Loading conversation…</p>}
        {conversation.data && <>
          <p role="status" className="text-sm font-medium">
            {thread?.state === "WAITING_FOR_CSR" ? "Waiting for an active CSR" : thread?.state === "CSR_ACTIVE" ? "A CSR has joined" :
              thread?.state === "RESOLVED" ? "Conversation resolved. Send a message to start a new one." : "Ask Zappy or request a CSR."}
          </p>
          <MessageList messages={conversation.data.messages} />
          <Composer pending={send.isPending || handoff.isPending} onSend={send.mutateAsync} />
          {(!thread || thread.state === "AI_ACTIVE" || thread.state === "RESOLVED") && (
            <Button type="button" variant="outline" disabled={send.isPending || handoff.isPending}
              onClick={() => handoff.mutate()}>Talk to a CSR</Button>
          )}
          {handoff.isError && <p role="alert">{handoff.error.message}</p>}
        </>}
      </DialogContent>
    </Dialog>
  );
}

export function StaffSupportInbox({ orderId, active = true }: { orderId?: number; active?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const { request, sessionId, orgId } = useSupportRequest();
  const client = useQueryClient();
  const inboxKey = ["support-chat", sessionId, orgId, "staff"];
  const threadKey = [...inboxKey, selected];
  const inbox = useQuery({
    queryKey: inboxKey,
    enabled: !!sessionId,
    queryFn: ({ signal }) => request<{ threads: Thread[] }>("/staff", undefined, signal),
    refetchInterval: 5000,
  });
  const conversation = useQuery({
    queryKey: threadKey,
    enabled: active && !!sessionId && !!selected,
    queryFn: ({ signal }) => request<Conversation>(`/staff/${selected}`, undefined, signal),
    refetchInterval: 3000,
  });
  const claim = useMutation({
    mutationFn: (id: string) => request(`/staff/${id}/claim`, {}),
    onSuccess: (_, id) => {
      setSelected(id);
      return client.invalidateQueries({ queryKey: inboxKey });
    },
    onError: () => client.invalidateQueries({ queryKey: inboxKey }),
  });
  const send = useMutation({
    mutationFn: (message: { requestId: string; body: string }) => request(`/staff/${selected}/messages`, message),
    onSuccess: () => client.invalidateQueries({ queryKey: threadKey }),
  });
  const resolve = useMutation({
    mutationFn: (action: "close" | "release") => request(`/staff/${selected}/${action}`, {}),
    onSuccess: () => {
      setSelected(null);
      return client.invalidateQueries({ queryKey: inboxKey });
    },
  });
  const threads = inbox.data?.threads.filter(thread => orderId == null || thread.orderId === orderId);
  const waiting = threads?.filter(thread => thread.state === "WAITING_FOR_CSR" || thread.state === "AI_ACTIVE").length ?? 0;

  return (
      <section aria-label="Zappy Chat" className="min-w-0 space-y-2 rounded-xl border border-fuchsia-600/35 bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Zappy Chat</h2>
          {waiting > 0 && <span role="status" className="rounded-full bg-fuchsia-950 px-2 py-0.5 text-xs font-semibold text-fuchsia-100">{waiting} waiting</span>}
        </div>
        {inbox.isError && <p role="alert">Couldn’t load the chat queue.</p>}
        <ul className="max-h-40 space-y-2 overflow-y-auto">
          {threads?.map(thread => (
            <li key={thread.id} className="flex items-center justify-between gap-2 rounded-lg border p-2">
              <span className="text-sm">{thread.orderId ? `Order #${thread.orderId}` : descriptions[thread.subject]}</span>
              {thread.state === "WAITING_FOR_CSR" || thread.state === "AI_ACTIVE" ? (
                <Button type="button" disabled={claim.isPending} onClick={() => claim.mutate(thread.id)}>{thread.state === "AI_ACTIVE" ? "Take over" : "Claim"}</Button>
              ) : <Button type="button" variant="outline" onClick={() => setSelected(thread.id)}>Open chat</Button>}
            </li>
          ))}
        </ul>
        {inbox.isPending && <p role="status">Loading chats…</p>}
        {threads?.length === 0 && <p role="status" className="text-sm text-muted-foreground">{orderId == null ? "No waiting or assigned chats." : "No waiting or assigned chat for this order."}</p>}
        {claim.isError && <p role="alert">{claim.error.message}</p>}
        {conversation.isError && <p role="alert">Couldn’t load the selected conversation.</p>}
        {selected && conversation.data && <>
          <MessageList messages={conversation.data.messages} />
          <Composer key={selected} pending={send.isPending || resolve.isPending} onSend={send.mutateAsync} />
          <Button type="button" variant="outline" disabled={send.isPending || resolve.isPending}
            onClick={() => resolve.mutate("close")}>Resolve chat</Button>
          <Button type="button" variant="outline" disabled={send.isPending || resolve.isPending}
            onClick={() => resolve.mutate("release")}>Return to Zappy</Button>
          {resolve.isError && <p role="alert">{resolve.error.message}</p>}
        </>}
      </section>
  );
}
