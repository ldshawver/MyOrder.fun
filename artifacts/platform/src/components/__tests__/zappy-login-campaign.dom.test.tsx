// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZappyLoginCampaign } from "../zappy-login-campaign";

const token=vi.hoisted(()=>async()=>"fixture-token");
vi.mock("@clerk/react",()=>({useAuth:()=>({getToken:token})}));
// Test the actual campaign controller and presentation, independent of Radix's
// portaling/focus internals already exercised by the Chromium browser proof.
vi.mock("@/components/ui/dialog",()=>({
  Dialog:({children}:{children:React.ReactNode})=><section role="dialog">{children}</section>,
  DialogContent:({children}:{children:React.ReactNode})=><div>{children}</div>,
  DialogTitle:({children}:{children:React.ReactNode})=><h2>{children}</h2>,
  DialogDescription:({children}:{children:React.ReactNode})=><p>{children}</p>,
}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
let root:Root|undefined,host:HTMLDivElement|undefined;
afterEach(async()=>{if(root)await act(async()=>root?.unmount());host?.remove();root=undefined;host=undefined;vi.unstubAllGlobals();});
const steps=[{emoji:"⚡",title:"First step",body:"Welcome",cta:"Continue"},{emoji:"✨",title:"Second step",body:"Review your order",cta:"Done"}];
async function render(){
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
  await act(async()=>root!.render(<><p>Ordering remains available</p><ZappyLoginCampaign scope="test-session"/></>));
}
function button(text:string){return [...host!.querySelectorAll("button")].find(b=>b.textContent===text)!;}
const response=(value:object)=>new Response(JSON.stringify(value));

describe("Zappy login campaign presentation",()=>{
  it("continues and skips the intro without acknowledging an announcement",async()=>{
    let claim=0;
    const fetch=vi.fn(async()=>response({campaign:claim++===0?{id:"intro",kind:"intro",steps}:null}));
    vi.stubGlobal("fetch",fetch);await render();
    await vi.waitFor(()=>expect(host?.textContent).toContain("First step"));
    await act(async()=>button("Continue").click());
    expect(host?.textContent).toContain("Second step");
    await act(async()=>button("Skip").click());
    await vi.waitFor(()=>expect(host?.querySelector("[role=dialog]")).toBeNull());
    expect(fetch.mock.calls.length).toBe(2);
  });
  it("explicitly acknowledges a shown announcement then keeps the application usable",async()=>{
    let claim=0;
    const fetch=vi.fn(async(url:string)=>url.endsWith("/acknowledge")?response({acknowledged:true}):response({campaign:claim++===0?{id:"notice",kind:"announcement",steps:[steps[0]]}:null}));
    vi.stubGlobal("fetch",fetch);await render();
    await vi.waitFor(()=>expect(host?.textContent).toContain("Zappy announcement"));
    await act(async()=>button("Acknowledge").click());
    await vi.waitFor(()=>expect(host?.querySelector("[role=dialog]")).toBeNull());
    expect(fetch.mock.calls.some(([url])=>url.endsWith("/notice/acknowledge"))).toBe(true);
    expect(host?.textContent).toContain("Ordering remains available");
  });
  it("leaves login and ordering available on campaign lookup failure",async()=>{
    vi.stubGlobal("fetch",vi.fn(async()=>new Response("unavailable",{status:503})));await render();
    expect(host?.querySelector("[role=dialog]")).toBeNull();
    expect(host?.textContent).toContain("Ordering remains available");
  });
});
