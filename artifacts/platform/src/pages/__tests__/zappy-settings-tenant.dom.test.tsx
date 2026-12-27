// @vitest-environment happy-dom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import ConciergeSettings from "../admin/concierge-settings";
const getToken=async()=>"fixture";
vi.mock("@clerk/react",()=>({useAuth:()=>({getToken,sessionId:"fixture-session"})}));
vi.mock("@/components/zappy-campaign-schedule",()=>({CampaignSchedule:()=>null}));
vi.mock("@/components/zappy-knowledge",()=>({ZappyKnowledgePanel:()=>null}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
const intro=[{emoji:"👋",title:"Saved fixture introduction",body:"Fixture content",cta:"Continue"}];
async function mount(scope:object|number,role="global_admin",tenantId?:number){
  const requests:string[]=[];
  const fetch=vi.fn(async(url:string)=>{
    requests.push(url);
    if(url==="/api/admin/zappy-tenant-options")return typeof scope==="number"?new Response(JSON.stringify({error:"Unable to load authorized tenants"}),{status:scope}):new Response(JSON.stringify(scope));
    if(url.startsWith("/api/admin/concierge-steps"))return new Response(JSON.stringify(intro));
    return new Response(JSON.stringify({}));
  });vi.stubGlobal("fetch",fetch);
  const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  await act(async()=>root.render(<ConciergeSettings role={role} tenantId={tenantId}/>));
  return {host,requests,close:async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}};
}
it("auto-selects a server-verified own tenant on fallback and keeps Intro, Announcements, Knowledge",async()=>{
  const {host,requests,close}=await mount({tenants:[{id:17,name:"Own tenant"}],ownTenantId:17,warning:"Other authorized tenants could not be loaded."},"global_admin",99);
  try{
    await vi.waitFor(()=>expect((host.querySelector('input[aria-label="Step 1 title"]') as HTMLInputElement)?.value).toBe("Saved fixture introduction"));
    expect(host.textContent).toContain("Intro Steps");
    expect(host.textContent).toContain("Announcements");
    expect(host.textContent).toContain("Knowledge");
    expect(host.textContent).toContain("Retry tenant list");
    expect(requests).toContain("/api/admin/concierge-steps?tenantId=17");
    expect(requests.some(path=>path.includes("tenantId=99"))).toBe(false);
    expect(host.querySelector("select")?.value).toBe("17");
  }finally{await close();}
});
it("selects the sole eligible global tenant and does not invent a membership when empty",async()=>{
  const single=await mount({tenants:[{id:23,name:"Only tenant"}],ownTenantId:null});
  try{
    await vi.waitFor(()=>expect(single.host.textContent).toContain("Intro Steps"));
    expect(single.requests).toContain("/api/admin/concierge-steps?tenantId=23");
  }finally{await single.close();}
  const empty=await mount({tenants:[],ownTenantId:null},"global_admin",999);
  try{
    await vi.waitFor(()=>expect(empty.host.textContent).toContain("No active authorized tenant"));
    expect(empty.requests).toEqual(["/api/admin/zappy-tenant-options"]);
    expect(empty.host.textContent).not.toContain("Intro Steps");
  }finally{await empty.close();}
});
it("shows explicit error and retry rather than an empty selector after denied scope lookup",async()=>{
  const {host,requests,close}=await mount(403,"admin",17);
  try{
    await vi.waitFor(()=>expect(host.textContent).toContain("Unable to load authorized tenants"));
    expect(host.textContent).toContain("Retry loading tenants");
    expect(requests).toEqual(["/api/admin/zappy-tenant-options"]);
  }finally{await close();}
});
