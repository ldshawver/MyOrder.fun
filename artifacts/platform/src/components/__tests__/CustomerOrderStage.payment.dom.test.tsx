// @vitest-environment happy-dom
import {act} from "react";
import {createRoot,type Root} from "react-dom/client";
import {afterEach,describe,it,expect,vi} from "vitest";
const mocks=vi.hoisted(()=>({getToken:async()=>"synthetic-token",invalidateQueries:vi.fn()}));
vi.mock("@clerk/react",()=>({useAuth:()=>({getToken:mocks.getToken})}));
vi.mock("@tanstack/react-query",()=>({useQueryClient:()=>({invalidateQueries:mocks.invalidateQueries})}));
vi.mock("@/components/AnimatedHourglass",()=>({default:()=>null}));
vi.mock("@/hooks/useOrderEvents",()=>({useOrderEvents:vi.fn()}));
import {CustomerOrderStage} from "../CustomerOrderStage";
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
let root:Root|undefined,host:HTMLDivElement|undefined;
afterEach(async()=>{if(root)await act(async()=>root!.unmount());host?.remove();root=undefined;host=undefined;vi.unstubAllGlobals();});
async function render(paymentStatus:string,tender:string,status="ready"){
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({preparerName:null}))));
 host=document.createElement("div");document.body.append(host);root=createRoot(host);
 await act(async()=>root!.render(<CustomerOrderStage order={{id:254,status,fulfillmentStatus:status,paymentStatus,selectedPaymentMethod:tender,createdAt:new Date(),deliveryMethod:"pickup"}}/>));
}
describe("customer pickup messaging requires payment verification",()=>{
 it("does not label an unpaid PayPal order ready even if its old fulfillment status is ready",async()=>{
  await render("unpaid","paypal");
  expect(host!.querySelector('[data-testid="customer-payment-pending"]')).not.toBeNull();
  expect(host!.textContent).toContain("Payment not confirmed");
  expect(host!.textContent).toContain("not cleared for pickup or delivery");
 });
 it("does not block the stage for verified paid orders",async()=>{
  await render("paid","paypal");expect(host!.querySelector('[data-testid="customer-payment-pending"]')).toBeNull();
 });
 it("keeps cash-on-pickup preparation distinct from paid digital fulfillment",async()=>{
  await render("unpaid","cash");expect(host!.querySelector('[data-testid="customer-payment-pending"]')).toBeNull();
 });
 it("shows cancellation instead of a new payment request",async()=>{
  await render("unpaid","paypal","cancelled");expect(host!.querySelector('[data-testid="customer-payment-pending"]')).toBeNull();
 });
});
