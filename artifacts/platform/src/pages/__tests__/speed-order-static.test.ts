import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("../speed-order.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
const layout = readFileSync(new URL("../../components/layout.tsx", import.meta.url), "utf8");

describe("Speed Order staff screen", () => {
  it("uses the server-ranked top twelve and same-tenant member service", () => {
    expect(page).toContain('"/api/speed-order/top-twelve"');
    expect(page).toContain("/api/speed-order/members?q=");
    expect(page).toContain('"X-Speed-Order-Member-Id"');
  });

  it("uses server categories and limits pin lookup to authorized edits", () => {
    expect(page).toContain("/api/speed-order/categories");
    expect(page).toContain("/api/speed-order/category-items?category=");
    expect(page).toContain("<img src={paymentQr}");
    expect(page).toContain("canPin && editSlot !== null && lookup.length >= 2");
    expect(page).toContain('"/api/speed-order/pins"');
    expect(page).toContain('method: "PUT"');
    expect(page).toContain('s.source === "pin" && s.slot !== editSlot');
    expect(page).toContain("Use automatic ranking");
    expect(page).toContain("changeQuantity(product.id, 1)");
    expect(page).toContain("changeQuantity(id, -1)");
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

  it("hands staff digital payment to a member-owned attempt and waits for verified payment", () => {
    expect(page).toContain('const [paymentMethod, setPaymentMethod] = useState<"cash" | "paypal">');
    expect(page).toContain('selectedPaymentMethod: paymentMethod');
    const handoff = page.indexOf('if (paymentMethod === "paypal")');
    expect(handoff).toBeGreaterThan(-1);
    expect(handoff).toBeLessThan(page.indexOf("/closeout`"));
    expect(page).toContain('qrcode.toDataURL(digitalOrder.url');
    expect(app).toContain('path="/pay/:id/*?"');
    expect(app).toContain('<SignInPage orderId={id} />');
    expect(page).toContain('"/api/checkout/digital/prepare"');
    expect(page).toContain('/api/speed-order/payment-attempts/');
    expect(page).toContain('digitalPayment.data?.status === "paid"');
    expect(app).toContain('path="/pay-attempt/:id/*?"');
    expect(app).toContain('<SignInPage attemptId={id} />');
    expect(page).toContain('disabled={!selectedMember || !!selectedMember.terms}');
  });

  it("is routed and linked only inside the staff surfaces", () => {
    expect(app).toContain('{isStaff && <Route path="/staff/speed-order"');
    expect(layout).toContain('{ href: "/staff/speed-order", label: "Speed Order", icon: Zap, roles: SHIFT_ROLES }');
  });

  it("uses the viewport as a dedicated register and offers browser full screen", () => {
    expect(layout).toContain('location === "/staff/speed-order"');
    expect(layout).toContain('speedScreen ? "Speed Order register"');
    expect(page).toContain("document.documentElement.requestFullscreen()");
    expect(page).toContain('document.addEventListener("fullscreenchange", update)');
    expect(page).toContain('lg:overflow-y-auto');
  });

  it("requires an explicit No Sale confirmation and keeps it out of the sale flow", () => {
    expect(page).toContain("Open cash drawer?");
    expect(page).toContain('request<{ sent: true }>("/api/speed-order/no-sale"');
    expect(page).toContain('disabled={!!busy || noSaleBusy || itemCount > 0}>No Sale');
  });

  it("renders separate product buttons and cash register receipt controls", () => {
    expect(page).toContain('aria-label="Current order"');
    expect(page).toContain('aria-label="Product categories"');
    expect(page).toContain('href="/staff/orders"');
    expect(page).toContain("Edit Top Sellers");
    expect(page).toContain('<button key={product.id} type="button"');
  });
});
