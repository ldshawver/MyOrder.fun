// @vitest-environment happy-dom
import {act} from "react";
import {readFileSync} from "node:fs";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import ConciergeSettings from "../admin/concierge-settings";
const getToken=async()=>"fixture";
vi.mock("@clerk/react",()=>({useAuth:()=>({getToken,sessionId:"fixture-session"})}));
vi.mock("@/components/zappy-campaign-schedule",()=>({CampaignSchedule:()=>null}));
vi.mock("@/components/zappy-knowledge",()=>({ZappyKnowledgePanel:()=>null}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
const intro=[{emoji:"👋",title:"Saved intro",body:"Intro content",cta:"Continue"}];
it("moves the existing legacy prompt to Zappy Settings with scoped save/reset and admin-only tab",async()=>{
  let saved:string|null="Existing legacy text";
  const writes:Array<{url:string;body:object}>=[];
  const fetch=vi.fn(async(url:string,opts?:RequestInit)=>{
    if(url==="/api/admin/zappy-tenant-options")return new Response(JSON.stringify({tenants:[{id:17,name:"Tenant"}],ownTenantId:17}));
    if(url.startsWith("/api/admin/concierge-steps"))return new Response(JSON.stringify(intro));
    if(url.startsWith("/api/admin/settings/zappy-legacy-prompt")){
      if(opts?.method==="PUT"){
        const body=JSON.parse(String(opts.body));writes.push({url,body});saved=body.aiConciergePrompt;
      }
      return new Response(JSON.stringify({aiConciergePrompt:saved,aiConciergePromptIsDefault:saved===null}));
    }
    return new Response(JSON.stringify({}));
  });vi.stubGlobal("fetch",fetch);
  const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  try{
    await act(async()=>root.render(<ConciergeSettings role="admin" tenantId={17}/>));
    await vi.waitFor(()=>expect(host.textContent).toContain("Legacy AI prompt"));
    const tab=[...host.querySelectorAll('[role="tab"]')].find(t=>t.textContent==="Legacy AI prompt")!;
    await act(async()=>tab.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0})));
    await vi.waitFor(()=>expect(host.querySelector("textarea")?.value).toBe("Existing legacy text"));
    expect(host.textContent).toContain("does not control current Zappy chat");
    const input=host.querySelector("textarea")!;
    await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(input,"Updated tenant prompt");input.dispatchEvent(new Event("input",{bubbles:true}));});
    const button=(text:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent===text)!;
    await act(async()=>button("Save legacy prompt").click());
    await vi.waitFor(()=>expect(host.textContent).toContain("Legacy prompt saved"));
    expect(writes).toEqual([{url:"/api/admin/settings/zappy-legacy-prompt?tenantId=17",body:{aiConciergePrompt:"Updated tenant prompt"}}]);
    await act(async()=>button("Reset draft to default").click());
    await act(async()=>button("Save legacy prompt").click());
    await vi.waitFor(()=>expect(writes).toHaveLength(2));
    expect(writes[1].body).toEqual({aiConciergePrompt:null});
    await act(async()=>root.render(<ConciergeSettings role="supervisor" tenantId={17}/>));
    await vi.waitFor(()=>expect(host.textContent).toContain("Intro Steps"));
    expect(host.textContent).not.toContain("Legacy AI prompt");
  }finally{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});

it("does not leave a second prompt editor or a stale prompt in general settings saves",()=>{
  const text=readFileSync(new URL("../admin/settings-page.tsx",import.meta.url),"utf8");
  expect(text).not.toContain('TabsTrigger value="ai"');
  expect(text).not.toContain("AI Concierge System Prompt");
  expect(text).toContain("aiConciergePrompt:undefined,aiConciergePromptIsDefault:undefined");
});
