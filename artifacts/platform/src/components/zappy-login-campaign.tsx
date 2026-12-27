import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export type ZappyStep = { emoji: string; title: string; body: string; cta: string };
export type ZappyPresentation = { id: string; kind: "intro" | "announcement"; steps: ZappyStep[] };

/** No arbitrary HTML, external link or media execution: Zappy's existing
 * local avatar and plain text steps work even if animation/audio is disabled. */
export function ZappyPresentationDialog({ campaign, onDismiss, onAcknowledge }: {
  campaign: ZappyPresentation; onDismiss: () => void; onAcknowledge: () => Promise<void>;
}) {
  const [position,setPosition]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const step=campaign.steps[position];
  if(!step) return null;
  const announcement=campaign.kind==="announcement";
  async function acknowledge() {
    setBusy(true); setError("");
    try { await onAcknowledge(); }
    catch {setError("Could not record your acknowledgment. Retry or choose Not now.");}
    finally {setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>{if(!open)onDismiss();}}>
    <DialogContent className="max-h-[92dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-2xl text-center motion-reduce:animate-none">
      <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">{announcement?"Zappy announcement":"Meet Zappy"}</p>
      {/* The existing looping GIF is 27 MB. Animate the existing small
          Zappy avatar in code so the login presentation has no large media
          fetch, autoplay dependency, audio or external URL. */}
      <img src="/zappy-new.png" alt="" className="mx-auto h-20 w-20 object-contain motion-safe:animate-bounce" />
      <span className="text-3xl" aria-hidden="true">{step.emoji}</span>
      <DialogTitle>{step.title}</DialogTitle>
      <DialogDescription className="whitespace-pre-wrap break-words text-base">{step.body}</DialogDescription>
      {!announcement && <p aria-live="polite" className="text-xs text-muted-foreground">Step {position+1} of {campaign.steps.length}</p>}
      {announcement ? <div className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" onClick={onDismiss}>Not now</Button>
        <Button disabled={busy} onClick={()=>void acknowledge()}>{busy?"Saving…":"Acknowledge"}</Button>
      </div> : <div className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" onClick={onDismiss}>Skip</Button>
        {position>0&&<Button variant="outline" onClick={()=>setPosition(n=>n-1)}>Back</Button>}
        <Button onClick={()=>position===campaign.steps.length-1?onDismiss():setPosition(n=>n+1)}>{step.cta}</Button>
      </div>}
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}

/** Mount only after verified user/approval/profile/disclaimer gates. Nothing
 * waits for this component during sign-in; failure leaves the app usable. */
export function ZappyLoginCampaign({ scope }: { scope:string }) {
  const { getToken }=useAuth();
  const [campaign,setCampaign]=useState<ZappyPresentation|null>(null);
  const alive=useRef(true);
  const displayedId=useRef<string|null>(null);
  const running=useRef(false);
  const started=useRef(false);
  const request=useCallback(async(path:string)=>{
    const token=await getToken();
    if(!token)throw Error("Not signed in");
    const response=await fetch(path,{method:"POST",cache:"no-store",signal:AbortSignal.timeout(8000),headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},body:"{}"});
    if(!response.ok)throw Error("Campaign unavailable");
    return response.json();
  },[getToken]);
  const next=useCallback(async()=>{
    if(running.current||!scope)return;
    running.current=true;
    try {
      const data=await request("/api/zappy-campaigns/next");
      if(alive.current){const shown=data.campaign?.steps?.length?data.campaign:null;displayedId.current=shown?.id??null;setCampaign(shown);}
    } catch { /* optional presentation must never block login or ordering */ }
    finally {running.current=false;}
  },[request,scope]);
  useEffect(()=>{
    alive.current=true;
    if(!started.current){started.current=true;void next();}
    return()=>{alive.current=false;};
  },[next]);
  function dismiss(){displayedId.current=null;setCampaign(null);void next();}
  async function acknowledge(){
    if(!campaign)return;
    const id=campaign.id;
    await request(`/api/zappy-campaigns/${encodeURIComponent(id)}/acknowledge`);
    if(displayedId.current===id)dismiss();
  }
  return campaign?<ZappyPresentationDialog key={campaign.id} campaign={campaign} onDismiss={dismiss} onAcknowledge={acknowledge}/>:null;
}
