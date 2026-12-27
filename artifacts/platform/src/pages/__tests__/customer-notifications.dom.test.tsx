// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({mutate:vi.fn()}));
vi.mock("@workspace/api-client-react",()=>({
  getListNotificationsQueryKey:()=>["/api/notifications",{}],
  useGetCurrentUser:()=>({data:{role:"user"}}),
  useMarkNotificationRead:()=>({mutate:mocks.mutate}),
  useListNotifications:()=>({isLoading:false,data:{unreadCount:2,notifications:[
    {id:1,resourceType:"order",resourceId:123,title:"Order #123 placed",message:"View your order",type:"order_status",isRead:false,createdAt:"2026-12-27T21:00:00Z"},
    {id:2,resourceType:"customer_credit",title:"Customer Credit added: $12.50",message:"Reason: goodwill",type:"payment_update",isRead:false,createdAt:"2026-12-27T21:00:00Z"},
    {id:3,resourceType:"order",resourceId:0,title:"Invalid order link",message:"No link",type:"order_status",isRead:true,createdAt:"2026-12-27T21:00:00Z"}
  ]}})
}));
vi.mock("@/hooks/usePushNotifications",()=>({normalizeNotificationRole:(r:string)=>r,usePushNotifications:()=>({permission:"granted",requestPermission:vi.fn()})}));
import Notifications from "../notifications";
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
it("renders scoped order and credit links and marks an unread alert on click",async()=>{
  const host=document.createElement("div");document.body.append(host);
  const root=createRoot(host);
  try{
    await act(async()=>root.render(createElement(QueryClientProvider,{client:new QueryClient()},createElement(Notifications))));
    expect(host.querySelector("[data-testid=link-order-notification-1]")?.getAttribute("href")).toBe("/orders/123");
    expect(host.querySelector("[data-testid=link-credit-notification-2]")?.getAttribute("href")).toBe("/credits");
    expect(host.querySelector("[data-testid=link-order-notification-3]")).toBeNull();
    const link=host.querySelector("[data-testid=link-order-notification-1]") as HTMLAnchorElement;
    await act(async()=>{link.click();});
    expect(mocks.mutate).toHaveBeenCalledWith({id:1},expect.anything());
  }finally{await act(async()=>root.unmount());host.remove();}
});
