// @vitest-environment happy-dom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {ZappyKnowledgePanel} from "../zappy-knowledge";
const getToken=async()=>"fixture";
vi.mock("@clerk/react",()=>({useAuth:()=>({getToken})}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
it("provides built-in knowledge and explicit tenant FAQ review and publication",async()=>{
  let status="draft";let version=1;const id="fixture-entry";
  const entry=()=>({entryId:id,origin:"csr",status,version,category:"general",question:"What is the sample menu?",answer:"A sample menu shows help.",actorId:42,createdAt:new Date().toISOString()});
  const fetch=vi.fn(async (url:string,opts?:RequestInit)=>{
    if(opts?.method==="POST"){const command=JSON.parse(String(opts.body));expect(command).toEqual({action:"publish",version:1,reviewed:true});status="published";version++;return new Response(JSON.stringify({entry:entry()}));}
    return new Response(JSON.stringify({registry:[{id:"built-in",topic:"Membership",status:"verified",statement:"Approved members only",source:"auth",verifiedOn:"2026-12-27",verifiedBy:"code"}],entries:[entry()],starters:[]}));
  });vi.stubGlobal("fetch",fetch);
  const el=document.createElement("div");document.body.append(el);const root=createRoot(el);
  try{
    await act(async()=>root.render(<ZappyKnowledgePanel tenantId={17}/>));
    await vi.waitFor(()=>expect(el.textContent).toContain("CSR suggestion"));
    expect(el.textContent).toContain("Approved members only");
    const button=(text:string)=>[...el.querySelectorAll("button")].find(b=>b.textContent===text)!;
    await act(async()=>button("Review & publish").click());
    expect(fetch.mock.calls.filter(c=>c[1]?.method==="POST")).toHaveLength(0);
    await act(async()=>button("Confirm publish").click());
    await vi.waitFor(()=>expect(el.textContent).toContain("PUBLISHED"));
    expect(fetch.mock.calls.some(([url])=>url.includes("fixture-entry?tenantId=17"))).toBe(true);
  }finally{await act(async()=>root.unmount());el.remove();vi.unstubAllGlobals();}
});
