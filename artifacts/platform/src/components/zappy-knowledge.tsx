import { useCallback,useEffect,useState } from "react";
import { useAuth } from "@clerk/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export const knowledgeCategories=["membership","checkout","pickup_delivery","order_status","credit","general"] as const;
type Category=typeof knowledgeCategories[number];
export type GenericFaq={category:Category;question:string;answer:string;aliases?:string[];genericConfirmed:true};
type Content=Omit<GenericFaq,"genericConfirmed">;
type Entry=Content & {entryId:string;status:"draft"|"published"|"disabled";version:number;actorId:number;origin:"admin"|"csr";createdAt:string};
type Registry={id:string;topic:string;status:string;statement:string;source:string;verifiedOn:string;verifiedBy:string;notes?:string};
type ProgrammedFaq={id:string;category:string;question:string;aliases:string[];answer:string;source:string;dynamic?:string};
type Result={entries:Entry[];registry:Registry[];programmedFaq:ProgrammedFaq[];starters:Content[];truncated:boolean};
const labels:Record<Category,string>={membership:"Membership",checkout:"Checkout",pickup_delivery:"Pickup & delivery",order_status:"Order status",credit:"Customer credit",general:"General"};
export function KnowledgeForm({initial,onSubmit,label="Save draft",onCancel}:{initial?:Content;onSubmit:(input:GenericFaq)=>Promise<unknown>;label?:string;onCancel?:()=>void}) {
  const [category,setCategory]=useState<Category>(initial?.category??"general");
  const [question,setQuestion]=useState(initial?.question??"");
  const [answer,setAnswer]=useState(initial?.answer??"");
  const [variants,setVariants]=useState((initial?.aliases??[]).join("\n"));
  const [confirmed,setConfirmed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  return <form className="space-y-2 rounded-lg border p-3" onSubmit={e=>{e.preventDefault();if(!confirmed||busy)return;setBusy(true);setError("");void onSubmit({category,question:question.trim(),answer:answer.trim(),aliases:variants.split("\n").map(v=>v.trim()).filter(Boolean),genericConfirmed:true}).then(()=>{setQuestion("");setAnswer("");setVariants("");setConfirmed(false);}).catch(e=>setError(e instanceof Error?e.message:"Unable to save")).finally(()=>setBusy(false));}}>
    <p className="text-sm text-muted-foreground">Write reusable, generic knowledge. Never copy customer names, private messages, phone numbers, addresses, order IDs, passwords or payment details. Only a supervisor or administrator can publish it.</p>
    <label className="block text-sm">Category<select className="block w-full rounded border bg-background p-2" value={category} onChange={e=>setCategory(e.target.value as Category)}>{knowledgeCategories.map(c=><option key={c} value={c}>{labels[c]}</option>)}</select></label>
    <label className="block text-sm">Question<Input value={question} maxLength={240} onChange={e=>setQuestion(e.target.value)} required minLength={5}/></label>
    <label className="block text-sm">Answer<textarea className="block w-full rounded border bg-background p-2" value={answer} maxLength={1200} onChange={e=>setAnswer(e.target.value)} required minLength={5} rows={4}/></label>
    <label className="block text-sm">Alternative question phrases (up to 6, one per line)<textarea className="block w-full rounded border bg-background p-2" maxLength={1446} value={variants} onChange={e=>setVariants(e.target.value)} rows={3}/></label>
    <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/><span>I removed all personal details, account/order identifiers and payment/credential information.</span></label>
    {error&&<p role="alert" className="text-destructive text-sm">{error}</p>}
    <div className="flex gap-2"><Button type="submit" disabled={!confirmed||busy||question.trim().length<5||answer.trim().length<5||variants.split("\n").filter(v=>v.trim()).length>6}>{busy?"Saving…":label}</Button>{onCancel&&<Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>}</div>
  </form>;
}
export function ZappyKnowledgePanel({tenantId}:{tenantId:number}) {
  const {getToken}=useAuth();
  const [data,setData]=useState<Result|null>(null);
  const [error,setError]=useState("");
  const [editing,setEditing]=useState<{entry?:Entry;initial?:Content;key:number}|null>(null);
  const [history,setHistory]=useState<{entryId:string;versions:Entry[]}|null>(null);
  const [review,setReview]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const request=useCallback(async <T,>(path="",body?:object):Promise<T>=>{
    const token=await getToken();if(!token)throw new Error("Sign in again.");
    const response=await fetch(`/api/admin/zappy-knowledge${path}?tenantId=${tenantId}`,{cache:"no-store",method:body?"POST":"GET",headers:{Authorization:`Bearer ${token}`,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const result=await response.json(); if(!response.ok)throw new Error(result.error??"Knowledge request failed");return result as T;
  },[getToken,tenantId]);
  const load=useCallback(async()=>{try{setError("");setData(await request<Result>());}catch(e){setError(e instanceof Error?e.message:"Unable to load knowledge");}},[request]);
  useEffect(()=>{void load();},[load]);
  async function save(input:GenericFaq){
    await request(editing?.entry?`/${editing.entry.entryId}`:"",editing?.entry?{action:"edit",version:editing.entry.version,content:input}:input);
    setEditing(null);await load();
  }
  async function act(entry:Entry,action:"publish"|"disable"){
    setBusy(true);try{await request(`/${entry.entryId}`,{action,version:entry.version,...(action==="publish"?{reviewed:true}:{})});setReview(null);await load();}catch(e){setError(e instanceof Error?e.message:"Unable to update");}finally{setBusy(false);}
  }
  if(!data)return <section><p role={error?"alert":"status"}>{error||"Loading knowledge…"}</p>{error&&<Button onClick={()=>void load()}>Retry</Button>}</section>;
  return <section className="space-y-5" aria-label="Zappy knowledge">
    <header><h2 className="text-lg font-bold">Zappy knowledge</h2><p className="text-sm text-muted-foreground">Published FAQs supplement verified system facts. Drafts and disabled entries are never sent to the AI. Live order, payment and account data always take precedence. This is not model training.</p></header>
    {error&&<p role="alert">{error}</p>}
    <details open className="rounded border p-3"><summary className="font-semibold">Programmed customer questions ({data.programmedFaq?.length??0})</summary><p className="text-sm text-muted-foreground">These verified answers work without the AI provider. They are read-only because they protect live policies and cannot be overridden by a tenant FAQ.</p>{data.programmedFaq?.map(item=><div key={item.id} className="border-b py-2"><strong>{item.question}</strong>{item.dynamic&&<span className="ml-2 text-xs text-muted-foreground">Live settings preview</span>}<p className="text-sm">{item.answer}</p><p className="text-xs">Also matches: {item.aliases.join("; ")}</p><p className="text-xs text-muted-foreground">Source: {item.source}</p></div>)}</details>
    <details className="rounded border p-3"><summary className="font-semibold">Built-in knowledge and restrictions ({data.registry.length})</summary><ul className="space-y-3 mt-3">{data.registry.map(item=><li key={item.id} className="border-b pb-2"><strong>{item.topic}</strong> · {item.status}<p>{item.statement}</p><p className="text-xs text-muted-foreground">Source: {item.source} · Verified: {item.verifiedOn} ({item.verifiedBy})</p>{item.notes&&<p className="text-xs">{item.notes}</p>}</li>)}</ul></details>
    <details className="rounded border p-3"><summary className="font-semibold">Starter draft suggestions ({data.starters.length})</summary><p className="text-xs">Review and customize these suggestions for your store. None has been published automatically.</p>{data.starters.map((starter,i)=><div key={starter.question} className="space-y-1 border-b py-2"><b>{starter.question}</b><p className="text-sm">{starter.answer}</p><Button variant="outline" onClick={()=>setEditing({initial:starter,key:i+1})}>Use as draft</Button></div>)}</details>
    <div className="flex justify-between"><h3 className="font-semibold">Tenant FAQs</h3><Button onClick={()=>setEditing({key:Date.now()})}>New draft</Button></div>
    {editing&&<><p className="text-sm">Editing a published FAQ withdraws its previous version until the new draft is reviewed and published.</p><KnowledgeForm key={editing.key} initial={editing.initial} onSubmit={save} onCancel={()=>setEditing(null)}/></>}
    {data.truncated&&<p role="alert">Only 500 entries are shown; not all records are included.</p>}
    {!data.entries.length&&<p>No tenant FAQs yet. Start with a draft or review a CSR suggestion.</p>}
    {data.entries.map(entry=><article key={entry.entryId} className="rounded border p-3 space-y-2">
      <div className="flex flex-wrap gap-2 text-xs"><strong>{entry.status.toUpperCase()}</strong><span>{labels[entry.category]}</span><span>v{entry.version}</span><span>{entry.origin==="csr"?"CSR suggestion":"Admin draft"}</span></div>
      <h4 className="font-semibold">{entry.question}</h4>{!!entry.aliases?.length&&<p className="text-xs">Alternative phrases: {entry.aliases.join("; ")}</p>}<p className="whitespace-pre-wrap text-sm">{entry.answer}</p>
      <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={()=>setEditing({entry,initial:entry,key:Date.now()})}>Edit draft</Button>
      {entry.status==="draft"&&<Button onClick={()=>setReview(entry.entryId)} disabled={busy}>Review & publish</Button>}
      {entry.status!=="disabled"&&<Button variant="outline" disabled={busy} onClick={()=>void act(entry,"disable")}>Disable</Button>}
      <Button variant="outline" onClick={()=>void request<{versions:Entry[]}>(`/${entry.entryId}/history`).then(r=>setHistory({entryId:entry.entryId,versions:r.versions})).catch(e=>setError(e.message))}>Version history</Button></div>
      {review===entry.entryId&&<div className="border p-2 text-sm"><p>Confirm the answer is accurate, generic, authorized for this tenant, and does not contradict live policy or reveal customer data.</p><Button disabled={busy} onClick={()=>void act(entry,"publish")}>Confirm publish</Button><Button variant="outline" onClick={()=>setReview(null)}>Cancel</Button></div>}
      {history?.entryId===entry.entryId&&<ul className="border p-2 text-sm">{history.versions.map(v=><li className="border-b p-2" key={v.version}>Version {v.version} · {v.status} · staff ID {v.actorId} · {new Date(v.createdAt).toLocaleString()}<p>{v.question}</p><p>{v.answer}</p></li>)}</ul>}
    </article>)}
  </section>;
}
