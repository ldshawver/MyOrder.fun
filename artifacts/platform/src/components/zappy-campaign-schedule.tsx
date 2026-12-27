import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ZappyPresentationDialog, type ZappyPresentation, type ZappyStep } from "@/components/zappy-login-campaign";

type Campaign = ZappyPresentation & {startsAt:string;endsAt:string|null;repeatCount:number|null;cancelledAt:string|null;createdAt:string};
const emptyAnnouncement:ZappyStep={emoji:"📣",title:"",body:"",cta:"Acknowledge"};

export function CampaignSchedule({tenantId,introDirty,kind,steps=[]}:{tenantId:number;introDirty?:boolean;kind:"intro"|"announcement";steps?:ZappyStep[]}) {
  const { getToken }=useAuth();
  const [campaigns,setCampaigns]=useState<Campaign[]>([]);
  const [timezone,setTimezone]=useState("");
  const [starts,setStarts]=useState("");
  const [ends,setEnds]=useState("");
  const [repeat,setRepeat]=useState("1");
  const [announcement,setAnnouncement]=useState<ZappyStep>(emptyAnnouncement);
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(true);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const pending=useRef<{serialized:string;id:string}|null>(null);
  const [preview,setPreview]=useState<ZappyPresentation|null>(null);
  const request=useCallback(async(path:string,body?:object)=>{
    const token=await getToken();
    if(!token)throw Error("Sign in again to manage Zappy campaigns.");
    const response=await fetch(`${path}?tenantId=${tenantId}`,{cache:"no-store",headers:{Authorization:`Bearer ${token}`,...(body?{"Content-Type":"application/json"}:{})},...(body?{method:"POST",body:JSON.stringify(body)}:{})});
    const data=await response.json().catch(()=>null);
    if(!response.ok)throw Error(data?.error??"Campaign request failed.");
    return data;
  },[getToken,tenantId]);
  const load=useCallback(async()=>{
    setLoading(true);setError("");
    try {const data=await request("/api/admin/zappy-campaigns");setCampaigns(data.campaigns);setTimezone(data.timezone);}
    catch(err){setError(err instanceof Error?err.message:"Could not load campaigns.");}
    finally{setLoading(false);}
  },[request]);
  useEffect(()=>{void load();},[load]);
  function local(instant:string|null) {
    if(!instant)return "No expiration";
    return new Intl.DateTimeFormat("en-US",{dateStyle:"medium",timeStyle:"short",timeZone:timezone}).format(new Date(instant));
  }
  async function schedule(){
    setBusy(true);setError("");setMessage("");
    try{
      const body={kind,startsLocal:starts,endsLocal:ends||null,repeatCount:repeat==="every"?null:Number(repeat),...(kind==="announcement"?{announcement}:{introDraft:steps})};
      const serialized=JSON.stringify(body);
      if(pending.current?.serialized!==serialized)pending.current={serialized,id:crypto.randomUUID()};
      await request("/api/admin/zappy-campaigns",{...body,requestId:pending.current.id});
      pending.current=null;
      setMessage("Campaign scheduled. It appears on eligible future sign-ins.");
      setStarts("");setEnds("");if(kind==="announcement")setAnnouncement(emptyAnnouncement);
      await load();
    }catch(err){setError(err instanceof Error?err.message:"Could not schedule campaign.");}
    finally{setBusy(false);}
  }
  async function cancel(id:string){
    if(!window.confirm("Cancel this campaign? It will no longer appear on future sign-ins."))return;
    setBusy(true);setError("");setMessage("");
    try{await request(`/api/admin/zappy-campaigns/${encodeURIComponent(id)}/cancel`,{});setMessage("Campaign cancelled.");await load();}
    catch(err){setError(err instanceof Error?err.message:"Could not cancel campaign.");}
    finally{setBusy(false);}
  }
  const previewSteps=kind==="announcement"?[announcement]:steps;
  return <section className="space-y-4 rounded-xl border p-4">
    <h2 className="text-lg font-bold">{kind==="intro"?"Schedule intro launch":"Scheduled announcements"}</h2>
    {loading?<p role="status">Loading campaigns…</p>:!timezone?<Button variant="outline" onClick={()=>void load()}>Retry loading campaigns</Button>:<>
      <p className="text-sm text-muted-foreground">Times use your tenant's timezone: <strong>{timezone}</strong>. After the scheduled start, each signed-in account sees this on eligible new logins, even across devices. A refreshed tab does not count again.</p>
      {kind==="intro"?<p className="text-sm">Save your intro draft first. Launching snapshots that draft, so later editing doesn't alter a live version. New intros replace older versions at launch.{introDirty&&<strong className="block text-destructive">Save changes before scheduling.</strong>}</p>:<div className="space-y-2">
        <label className="block text-sm">Emoji<Input maxLength={16} value={announcement.emoji} onChange={e=>setAnnouncement(v=>({...v,emoji:e.target.value}))}/></label>
        <label className="block text-sm">Announcement title<Input maxLength={120} required value={announcement.title} onChange={e=>setAnnouncement(v=>({...v,title:e.target.value}))}/></label>
        <label className="block text-sm">Announcement message<textarea className="mt-1 w-full rounded-md border bg-background p-2" maxLength={1000} rows={4} value={announcement.body} onChange={e=>setAnnouncement(v=>({...v,body:e.target.value}))}/></label>
        <p className="text-xs text-muted-foreground">Acknowledging permanently dismisses this campaign. Not now or closing it postpones until a future eligible login, subject to the repetition limit.</p>
      </div>}
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm">Start (tenant time)<Input type="datetime-local" value={starts} onChange={e=>setStarts(e.target.value)}/></label>
        <label className="text-sm">End (tenant time) {kind==="intro"?"— optional":""}<Input type="datetime-local" value={ends} onChange={e=>setEnds(e.target.value)}/></label>
      </div>
      <label className="block text-sm">Show on eligible logins
        <select className="mt-1 block w-full rounded-md border bg-background p-2" value={repeat} onChange={e=>setRepeat(e.target.value)}>
          <option value="1">Once</option><option value="2">Twice</option><option value="3">Three times</option>
          {kind==="announcement"&&<option value="every">Every login during schedule, until acknowledged</option>}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!previewSteps.length||previewSteps.some(step=>!step.title.trim()||!step.body.trim())} onClick={()=>setPreview({id:"preview",kind,steps:previewSteps})}>Preview</Button>
        <Button disabled={busy||!starts||Boolean(introDirty)||(kind==="announcement"&&(!ends||!announcement.title.trim()||!announcement.body.trim()||!announcement.emoji.trim()))} onClick={()=>void schedule()}>{busy?"Working…":kind==="intro"?"Schedule intro":"Schedule announcement"}</Button>
      </div>
      <div className="space-y-2">
        <h3 className="font-semibold">Scheduled and previous {kind==="intro"?"intro versions":"announcements"}</h3>
        {campaigns.filter(c=>c.kind===kind).length===0&&<p className="text-sm text-muted-foreground">None scheduled.</p>}
        {campaigns.filter(c=>c.kind===kind).map(c=><article key={c.id} className="rounded-md border p-3 space-y-1">
          <div className="flex items-start justify-between gap-2">
            <p className="font-medium">{c.steps[0]?.title ?? kind}</p>
            <p className="text-xs font-semibold">{c.cancelledAt?"Cancelled":Date.parse(c.startsAt)>Date.now()?"Scheduled":c.endsAt&&Date.parse(c.endsAt)<=Date.now()?"Ended":"Launched"}</p>
          </div>
          <p className="text-xs text-muted-foreground">{local(c.startsAt)} – {local(c.endsAt)} · {c.repeatCount===null?"Every login":`${c.repeatCount} login(s)`}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={()=>setPreview(c)}>Preview</Button>
            {!c.cancelledAt&&(!c.endsAt||Date.parse(c.endsAt)>Date.now())&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void cancel(c.id)}>Cancel</Button>}
          </div>
        </article>)}
      </div>
    </>}
    {message&&<p role="status">{message}</p>}
    {error&&<p role="alert" className="text-destructive">{error}</p>}
    {preview&&<ZappyPresentationDialog key={preview.id} campaign={preview} onDismiss={()=>setPreview(null)} onAcknowledge={async()=>setPreview(null)}/>}
  </section>;
}
