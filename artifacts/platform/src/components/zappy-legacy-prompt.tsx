import {useCallback,useEffect,useState} from "react";
import {useAuth} from "@clerk/react";
import {Button} from "@/components/ui/button";

const maxChars=8000;
type Prompt={aiConciergePrompt:string|null;aiConciergePromptIsDefault:boolean};
export function ZappyLegacyPrompt({tenantId}:{tenantId:number}){
  const {getToken}=useAuth();
  const [draft,setDraft]=useState("");
  const [saved,setSaved]=useState<string|null>(null);
  const [loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const request=useCallback(async(body?:{aiConciergePrompt:string|null},signal?:AbortSignal):Promise<Prompt>=>{
    const token=await getToken();if(!token)throw new Error("Sign in again to manage the legacy prompt.");
    const response=await fetch(`/api/admin/settings/zappy-legacy-prompt?tenantId=${tenantId}`,{signal,cache:"no-store",method:body?"PUT":"GET",headers:{Authorization:`Bearer ${token}`,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const data=await response.json();if(!response.ok)throw new Error(data.error??"Unable to save legacy prompt.");
    if(data.aiConciergePrompt!==null&&typeof data.aiConciergePrompt!=="string")throw new Error("Invalid prompt response.");
    return data;
  },[getToken,tenantId]);
  const load=useCallback(async(signal?:AbortSignal)=>{
    setLoaded(false);setError("");setMessage("");
    try{const data=await request(undefined,signal);if(signal?.aborted)return;setSaved(data.aiConciergePrompt);setDraft(data.aiConciergePrompt??"");setLoaded(true);}
    catch(e){if(!signal?.aborted)setError(e instanceof Error?e.message:"Unable to load legacy prompt.");}
  },[request]);
  useEffect(()=>{const controller=new AbortController();void load(controller.signal);return()=>controller.abort();},[load]);
  async function save(){
    setBusy(true);setError("");setMessage("");
    try{const data=await request({aiConciergePrompt:draft.trim()?draft:null});setSaved(data.aiConciergePrompt);setDraft(data.aiConciergePrompt??"");setMessage("Legacy prompt saved.");}
    catch(e){setError(e instanceof Error?e.message:"Unable to save legacy prompt.");}
    finally{setBusy(false);}
  }
  return <section aria-label="Legacy AI prompt" className="space-y-4 rounded-xl border p-4">
    <h2 className="text-lg font-bold">Legacy AI prompt</h2>
    <p className="text-sm text-muted-foreground">Advanced compatibility setting for the legacy catalogue-assistant API only. Current Zappy customer chat uses the verified policy and Knowledge system; this prompt does not control current Zappy chat, intro steps, or announcements.</p>
    {!loaded?<><p role={error?"alert":"status"}>{error||"Loading saved legacy prompt…"}</p>{error&&<Button onClick={()=>void load()}>Retry loading prompt</Button>}</>:<>
      <p className="text-xs text-muted-foreground">Admin-only. Leave blank to restore the built-in legacy default. Placeholders: <code>{"{{itemCount}}"}</code>, <code>{"{{catalog}}"}</code>, <code>{"{{cart_context}}"}</code>, <code>{"{{knowledge}}"}</code>.</p>
      <label className="block text-sm">Legacy prompt text<textarea rows={12} maxLength={maxChars} value={draft} disabled={busy} onChange={e=>{setDraft(e.target.value);setMessage("");}} className="mt-1 block w-full rounded border bg-background p-3 font-mono text-xs"/></label>
      <p className="text-xs">{draft.length} / {maxChars}{saved===null?" · Using the built-in default":""}</p>
      <div className="flex flex-wrap gap-2"><Button disabled={busy||draft===(saved??"")} onClick={()=>void save()}>{busy?"Saving…":"Save legacy prompt"}</Button><Button variant="outline" disabled={busy||draft===""} onClick={()=>{setDraft("");setMessage("");}}>Reset draft to default</Button></div>
      {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
    </>}
  </section>;
}
