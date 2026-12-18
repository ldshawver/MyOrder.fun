// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import OrderDetail from "@/pages/order-detail";

const state = vi.hoisted(() => ({
  token: async () => "test", role: "admin", refresh: vi.fn(),
  order: { id: 91, status: "ready", paymentStatus: "paid", paymentMethod: "cash", selectedPaymentMethod: "cash",
    subtotal: 20, total: 20, tax: 0, items: [], createdAt: "2026-01-01T11:30:00Z", deliveryMethod: "pickup" },
}));
vi.mock("wouter", () => ({ useParams: () => ({ id: "91" }), Link: () => null }));
vi.mock("@clerk/react", () => ({ useAuth: () => ({ getToken: state.token }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: state.refresh }) }));
vi.mock("@workspace/api-client-react", () => ({
  useGetOrder: () => ({ data: state.order }), useGetOrderNotes: () => ({ data: [] }),
  getGetOrderNotesQueryKey: () => [], getGetOrderQueryKey: () => ["order",91], useAddOrderNote: () => ({}),
  useGetCurrentUser: () => ({ data: { role: state.role } }), OrderPaymentStatus: { paid: "paid", unpaid: "unpaid" },
}));
vi.mock("@/hooks/usePushNotifications", () => ({ normalizeNotificationRole: (r: string) => r, usePushNotifications: () => null }));
vi.mock("@/components/OrderCardDetails", () => ({ OrderCardDetails: () => null }));
vi.mock("@/components/SupervisorOrderEditor", () => ({ SupervisorOrderEditor: () => null }));
vi.mock("@/components/OrderCourier", () => ({ OrderCourier: () => null }));
vi.mock("@/components/CustomerOrderStage", () => ({ CustomerOrderStage: () => null }));
vi.mock("@/components/CatalogNotice", () => ({ CatalogNotice: () => null }));
vi.mock("@/components/PayPalCheckoutButton", () => ({ PayPalCheckoutButton: () => null }));

it("Order Details only saves after explicit manual receipt confirmation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
    if (options?.method === "POST") calls.push([url, JSON.parse(String(options.body))]);
    return new Response(JSON.stringify({ status: 200, balance: 0 }), { status: 200 });
  });
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  const render = () => act(async () => { root.render(<OrderDetail />); });
  const button = () => Array.from(node.querySelectorAll("button")).find(b => b.textContent?.startsWith("Correct cash"));
  try {
    state.role = "csr"; await render(); expect(button()).toBeUndefined();
    state.role = "admin"; state.order.status = "completed"; await render(); expect(button()).toBeUndefined();
    state.order.status = "ready"; await render();
    await act(async () => { button()!.click(); });
    const form = node.querySelector<HTMLFormElement>('[data-testid="external-tender-form"]')!;
    const data = { provider: "Square", amount: "20.00", reference: "SAMPLE123", reason: "Incorrect tender" };
    for (const [name,value] of Object.entries(data)) (form.elements.namedItem(name) as HTMLInputElement).value = value;
    const submit = () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await submit(); expect(calls).toHaveLength(0);
    (form.elements.namedItem("confirmed") as HTMLInputElement).checked = true;
    await submit();
    expect(calls).toEqual([["/api/admin/orders/91/external-tender", { ...data, confirmed: true }]]);
    expect(state.refresh).toHaveBeenCalled();
    state.order.paymentMethod = "external_digital"; await render();
    expect(node.textContent).toContain("Recorded by staff, not gateway verified");
    expect(button()).toBeUndefined();
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals(); }
});
