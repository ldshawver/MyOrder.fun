import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("../speed-order.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
const layout = readFileSync(new URL("../../components/layout.tsx", import.meta.url), "utf8");

describe("Speed Order staff screen", () => {
  it("uses the server-ranked top nine and same-tenant member service", () => {
    expect(page).toContain('"/api/speed-order/top-nine"');
    expect(page).toContain("/api/speed-order/members?q=");
    expect(page).toContain('className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"');
    expect(page).toContain('"X-Speed-Order-Member-Id"');
  });

  it("shows category controls above products and can load more items into the same order", () => {
    const categoryControls = page.indexOf('aria-label="Product categories"');
    expect(categoryControls).toBeGreaterThan(-1);
    expect(categoryControls).toBeLessThan(page.indexOf('className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"'));
    expect(page).toContain('"/api/speed-order/categories"');
    expect(page).toContain("/api/speed-order/category-items?");
    expect(page).toContain("getNextPageParam: page => page.nextCursor");
    expect(page).toContain("changeQuantity(id, 1)");
  });

  it("reuses authoritative conversion, quote, order, and cash closeout", () => {
    expect(page).toContain('"/api/cart/convert"');
    expect(page).toContain('"/api/checkout/quote"');
    expect(page).toContain('"/api/orders"');
    expect(page).toContain("/closeout`");
    expect(page).toContain('paymentMethod: "cash"');
    expect(page).toContain('deliveryMethod: "pickup"');
    expect(page).toContain('"/api/speed-order/guest", { method: "POST" }');
  });

  it("separates cash placement, drawer and explicit receipt confirmation", () => {
    const place = page.slice(page.indexOf("async function placeOrder"), page.indexOf("async function cashAction"));
    expect(place).toContain("setCashOrder({ id: order.id");
    expect(place).not.toContain("/closeout");
    expect(place).not.toContain("open_cash_drawer");
    const settlement = page.slice(page.indexOf("async function cashAction"), page.indexOf("if (cashOrder) return"));
    expect(settlement).toContain('action: "open_cash_drawer"');
    expect(settlement).toContain("idempotencyKey: cashOrder.key");
    expect(settlement).not.toContain('"/api/orders"');
    expect(page).toContain("Leave check open");
  });

  it("hands digital payment to the member's existing order and waits for verified payment", () => {
    expect(page).toContain('const [paymentMethod, setPaymentMethod] = useState<"cash" | "paypal">');
    expect(page).toContain('selectedPaymentMethod: paymentMethod');
    const handoff = page.indexOf('if (paymentMethod === "paypal")');
    expect(handoff).toBeGreaterThan(-1);
    expect(handoff).toBeLessThan(page.indexOf("/closeout`"));
    expect(page).toContain('qrcode.toDataURL(digitalOrder.url');
    expect(app).toContain('path="/pay/:id/*?"');
    expect(app).toContain('<SignInPage orderId={id} />');
    expect(page).toContain('digitalPayment.data?.paymentStatus === "paid"');
    expect(page).toContain('disabled={!selectedMember || !!selectedMember.terms}');
  });

  it("is routed and linked only inside the staff surfaces", () => {
    expect(app).toContain('{isStaff && <Route path="/staff/speed-order"');
    expect(layout).toContain('{ href: "/staff/speed-order", label: "Speed Order", icon: Zap, roles: SHIFT_ROLES }');
  });

  it("uses a register-style product grid and exposes an Orders shortcut", () => {
    expect(page).toContain("MyOrder register");
    expect(page).toContain("MyOrder catalogue only");
    expect(page).toContain('href="/staff/orders"');
    expect(page).toContain("Tap to add");
    expect(page).toContain("object-cover");
  });
});
