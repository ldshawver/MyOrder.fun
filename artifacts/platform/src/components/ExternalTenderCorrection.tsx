import { useState, type FormEvent } from "react";

type Props = { orderId: number; total: number; getToken: () => Promise<string | null>; refresh: () => Promise<unknown> };

export function ExternalTenderCorrection({ orderId, total, getToken, refresh }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || saved) return;
    const fields = new FormData(event.currentTarget);
    if (fields.get("confirmed") !== "yes" || fields.get("amount") !== total.toFixed(2)) {
      setMessage("Confirm the full amount on the external receipt."); return;
    }
    setBusy(true); setMessage("");
    try {
      const token = await getToken();
      if (!token) throw new Error();
      const response = await fetch("/api/admin/orders/" + orderId + "/external-tender", {
        method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: fields.get("provider"), amount: fields.get("amount"),
          reference: fields.get("reference"), reason: fields.get("reason"), confirmed: true }),
      });
      const result = await response.json();
      if (!response.ok || result.status !== 200) { setMessage(result.error ?? "Correction not confirmed. Refresh the check."); return; }
      setSaved(true);
      await refresh();
    } catch { setMessage("Refresh and verify the check before retrying with the same receipt."); }
    finally { setBusy(false); }
  }
  if (saved) return <p role="status">External digital receipt recorded. No new charge. {message}</p>;
  if (!open) return <button type="button" className="rounded-lg border px-4 py-3 font-semibold" onClick={() => setOpen(true)}>Correct cash to external digital</button>;
  const field = "mt-1 block w-full rounded-lg border bg-background p-3";
  return <form onSubmit={submit} data-testid="external-tender-form" className="space-y-3 rounded-xl border p-4 text-sm" autoComplete="off">
    <h3 className="font-semibold">Cash → External digital · ${total.toFixed(2)}</h3>
    <p>Use only when the full payment was received elsewhere and no cash was collected. This reduces expected cash. MyOrder does not verify or charge the provider.</p>
    <fieldset disabled={busy} className="grid gap-3">
      <label>Provider<select name="provider" required className={field} defaultValue="">
        <option value="" disabled>Select provider</option>
        {["Zelle","Venmo","Cash App","Square","Other external terminal"].map(p => <option key={p}>{p}</option>)}
      </select></label>
      <label>Amount received (USD)<input className={field} name="amount" placeholder="0.00" inputMode="decimal" required /></label>
      <label>Transaction reference<input className={field} name="reference" minLength={6} maxLength={80} required pattern={"[A-Za-z0-9_\\-]+"} /></label>
      <label>Reason for correction<textarea className={field} name="reason" required minLength={8} maxLength={240} /></label>
      <p>Do not enter card numbers, passwords or account details.</p>
      <label><input type="checkbox" required name="confirmed" value="yes" /> I checked the provider receipt and confirmed full payment outside MyOrder.</label>
      <div className="flex gap-3"><button className="rounded-lg bg-primary px-4 py-3 text-primary-foreground" type="submit">{busy ? "Saving…" : "Save correction"}</button>
        <button type="button" onClick={() => { setOpen(false); setMessage(""); }}>Cancel</button></div>
    </fieldset>
    {message && <p role="alert">{message}</p>}
  </form>;
}
