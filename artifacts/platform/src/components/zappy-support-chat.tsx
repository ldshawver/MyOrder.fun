import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import { useAuth } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KnowledgeForm } from "@/components/zappy-knowledge";

type Context = { subject: "shared" } | { subject: "order"; orderId: number };
type Thread = { id: string; state: "assistant" | "queued" | "claimed" | "closed"; subject: "general" | "checkout" | "order"; orderId: number | null; escalationReason?: string | null; updatedAt?: string };
type Message = { id: number; sender: "customer" | "assistant" | "staff"; body: string };
type Conversation = { thread: Thread | null; messages: Message[]; history?: Thread[] };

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

function MessageList({ messages, customer = false }: { messages: Message[]; customer?: boolean }) {
  const scroll = useRef<HTMLOListElement>(null);
  const lastId = messages.at(-1)?.id;
  useEffect(() => { if (customer && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [lastId, customer]);
  return (
    <ol ref={scroll} className={customer ? "min-w-0 max-h-80 space-y-2 overflow-y-auto p-1" : "max-h-64 space-y-2 overflow-y-auto"} aria-label="Conversation" aria-live={customer ? "polite" : undefined}>

      {messages.map(message => (
        <li key={message.id} className={customer ? `max-w-[90%] rounded-2xl border px-3 py-2 ${message.sender === "customer" ? "ml-auto bg-primary/10 border-primary/30" : "mr-auto bg-background/70"}` : "rounded-lg border px-3 py-2"}>
          <p className="text-xs font-semibold text-muted-foreground">{customer && message.sender==="staff"?"Customer Service Representative":speakers[message.sender]}</p>
          <p className="whitespace-pre-wrap break-words text-sm">{customer?message.body.replace(/\bCSR\b/gi,"Customer Service Representative"):message.body}</p>
        </li>
      ))}
    </ol>
  );
}

function Composer({ pending, onSend, customer = false }: { pending: boolean; onSend: (message: { requestId: string; body: string }) => Promise<unknown>; customer?: boolean }) {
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
        <Input aria-label={customer ? "Message Zappy" : "Message"} value={text} maxLength={2000} disabled={pending}
          placeholder={customer ? "Say hello or ask a question…" : "Type a message"} onChange={event => setText(event.target.value)} className="min-w-0" data-testid={customer ? "input-chat" : undefined} />
        <Button type="submit" disabled={pending || !text.trim()} data-testid={customer ? "button-send" : undefined}>{pending ? "Sending…" : "Send"}</Button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">Couldn’t confirm delivery. Try Send again.</p>}
    </form>
  );
}

export function CustomerSupportChat({ context = { subject: "shared" }, appearance = "concierge" }: { context?: Context; appearance?: "concierge" | "cart" }) {
  const { request, stream, sessionId, orgId } = useSupportRequest();
  const client = useQueryClient();
  const reducedMotion = useReducedMotion();
  const headingId = useId();
  const shared = context.subject === "shared";
  const identity = JSON.stringify([sessionId, orgId]);
  const [historySelection, setHistorySelection] = useState<{ identity: string; threadId: string } | null>(null);
  const selectedId = shared && historySelection?.identity === identity ? historySelection.threadId : null;
  const key = ["support-chat", sessionId, orgId, "customer", shared ? "shared" : `order:${context.orderId}`];
  const selectedKey = selectedId ? [...key, selectedId] : key;
  const basePath = shared ? "/customer/shared" : `/customer?subject=order&orderId=${context.orderId}`;
  const queryPath = shared && selectedId ? `${basePath}?threadId=${encodeURIComponent(selectedId)}` : basePath;
  const conversation = useQuery({
    queryKey: selectedKey,
    enabled: !!sessionId,
    queryFn: ({ signal }) => request<Conversation>(queryPath, undefined, signal),
    refetchInterval: 3500,
  });
  // Do not show an old transcript after an authorization/request error or sign-out.
  const data = conversation.isSuccess && sessionId ? conversation.data : undefined;
  const thread = data?.thread;
  async function ensureThread() {
    if (!sessionId || !data) throw new Error("Chat is not ready. Try again shortly.");
    if (thread && thread.state !== "closed") return thread.id;
    // Opening the panel or loading past conversations is read-only. Only an
    // explicit submitted message can activate a new shared conversation.
    const result = await request<{ thread: Thread }>(shared ? "/customer/shared" : "/customer", shared ? {} : context);
    return result.thread.id;
  }
  const send = useMutation({
    mutationFn: async (message: { requestId: string; body: string }) =>
      stream<Conversation>(`/customer/${await ensureThread()}/messages/stream`, message),
    onSuccess: async result => {
      await client.cancelQueries({ queryKey: selectedKey });
      const response = { ...result, history: data?.history };
      if (selectedId && result.thread?.id !== selectedId) {
        // Replying to a resolved history starts/reuses the current shared thread.
        setHistorySelection(null);
        client.setQueryData(key, response);
      } else {
        client.setQueryData(selectedKey, response);
      }
      // Refresh the history/current-thread choice for both entry surfaces.
      await client.invalidateQueries({ queryKey: key });
    },
  });
  const handoff = useMutation({
    mutationFn: async () => {
      if (!thread || thread.state !== "assistant") throw new Error("This conversation changed. Try again.");
      return request(`/customer/${thread.id}/handoff`, {});
    },
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });
  const pending = send.isPending || handoff.isPending;
  const history = data?.history ?? [];
  return (
    <section aria-labelledby={headingId} data-testid="zappy-customer-chat" className="min-w-0 overflow-hidden rounded-2xl border border-blue-500/25 bg-card shadow-sm">
      <div className="flex min-w-0 items-center gap-3 border-b border-border/50 p-3 sm:p-4">
        {appearance === "cart" && <img src={reducedMotion ? "/zappy-new.png" : "/assets/media/happy-animated.gif"} alt="" loading="lazy" decoding="async" className="h-[76px] w-[56px] shrink-0 rounded-xl border border-blue-500/30 object-cover sm:h-24 sm:w-[68px]" data-testid="zappy-cart-avatar" />}
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="text-base font-bold">{shared ? "Zappy Concierge" : "Zappy · Order support"}</h2>
          <p className="text-xs text-muted-foreground">Say hello or ask a question. A Customer Service Representative can join when you need a person.</p>
        </div>
      </div>
      <div className="min-w-0 space-y-3 p-3 sm:p-4">
        {conversation.isError && <p role="alert" className="text-sm text-destructive">Couldn’t load this chat. Try again shortly.</p>}
        {conversation.isPending && <p role="status" className="text-sm text-muted-foreground">{sessionId ? "Loading conversation…" : "Sign in to use chat."}</p>}
        {data && <>
          <p role="status" className="text-sm font-medium">
            {thread?.state === "queued" ? "Waiting for an active Customer Service Representative" : thread?.state === "claimed" ? "A Customer Service Representative has joined" :
              thread?.state === "closed" ? "Conversation resolved. Send a message to start or continue the current chat." : thread ? "Zappy is ready to help." : "Hi, I’m Zappy. What can I help you with?"}
          </p>
          {shared && history.length > 1 && (
            <label className="block text-xs text-muted-foreground">
              Recent conversations
              <select aria-label="Recent conversations" className="mt-1 w-full min-w-0 rounded-md border border-border bg-background p-2 text-sm text-foreground" value={selectedId ?? ""} disabled={pending}
                onChange={event => setHistorySelection(event.target.value ? { identity, threadId: event.target.value } : null)}>
                <option value="">Current conversation</option>
                {history.map(entry => <option key={entry.id} value={entry.id}>{descriptions[entry.subject]} · {entry.state === "closed" ? "Resolved" : entry.state === "queued" ? "Waiting for a Customer Service Representative" : entry.state === "claimed" ? "With a Customer Service Representative" : "Zappy"}{entry.updatedAt ? ` · ${new Date(entry.updatedAt).toLocaleString()}` : ""}</option>)}
              </select>
            </label>
          )}
          {data.messages.length > 0 && <MessageList messages={data.messages} customer />}
          <Composer pending={pending} onSend={send.mutateAsync} customer />
          {thread?.state === "assistant" && data.messages.length > 0 && (
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => handoff.mutate()}>Talk to a Customer Service Representative</Button>
          )}
          {handoff.isError && <p role="alert" className="text-sm text-destructive">{handoff.error.message}</p>}
          <p className="text-xs text-muted-foreground">Keep passwords and payment details out of chat.</p>
        </>}
      </div>
    </section>
  );
}

export function StaffSupportInbox({ orderId, active = true }: { orderId?: number; active?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [teaching,setTeaching]=useState(false);
  const [taught,setTaught]=useState(false);
  useEffect(()=>{setTeaching(false);setTaught(false);},[selected]);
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
  const waiting = threads?.filter(thread => thread.state === "queued" || thread.state === "assistant").length ?? 0;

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
              {thread.state === "queued" || thread.state === "assistant" ? (
                <Button type="button" disabled={claim.isPending} onClick={() => claim.mutate(thread.id)}>{thread.state === "assistant" ? "Take over" : "Claim"}</Button>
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
          {conversation.data.messages.some(m=>m.sender==="staff")&&<Button type="button" variant="outline" onClick={()=>{setTeaching(true);setTaught(false);}}>Teach Zappy</Button>}
          {teaching&&<KnowledgeForm key={`teach-${selected}`} label="Submit for review" onCancel={()=>setTeaching(false)} onSubmit={async input=>{await request(`/staff/${selected}/teach`,input);setTeaching(false);setTaught(true);}}/>}
          {taught&&<p role="status">Suggested FAQ saved as a draft for supervisor review.</p>}
          <Button type="button" variant="outline" disabled={send.isPending || resolve.isPending}
            onClick={() => resolve.mutate("close")}>Resolve chat</Button>
          <Button type="button" variant="outline" disabled={send.isPending || resolve.isPending}
            onClick={() => resolve.mutate("release")}>Return to Zappy</Button>
          {resolve.isError && <p role="alert">{resolve.error.message}</p>}
        </>}
      </section>
  );
}
