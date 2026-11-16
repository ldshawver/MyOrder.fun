import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { staffQueueView, visibleStaffPanels } from "../staffQueueViews";

describe("staff queue views", () => {
  it("maps the three CSR pages", () => {
    expect(staffQueueView("/staff")).toBe("info");
    expect(staffQueueView("/staff?openGeneralQueue=1")).toBe("info");
    expect(staffQueueView("/orders")).toBe("orders");
    expect(staffQueueView("/staff/completed")).toBe("completed");
    expect(staffQueueView("/staff/info?openGeneralQueue=1&returnOrder=91")).toBe("info");
  });

  it("keeps Orders to the open cards and Shift info off that board", () => {
    expect(visibleStaffPanels("orders", true)).toMatchObject({
      orderCards: true,
      generalQueue: false,
      shiftInfo: false,
      clockIn: false,
      completedOrders: false,
      laneHeaders: false,
      clockOutOnOrders: false,
    });
    expect(visibleStaffPanels("info", true)).toMatchObject({ shiftInfo: true, orderCards: false });
    expect(visibleStaffPanels("info", false)).toMatchObject({ clockIn: true, generalQueue: true, orderCards: false });
    expect(visibleStaffPanels("completed", true).completedOrders).toBe(true);
    expect(visibleStaffPanels("completed", false).orderCards).toBe(false);
  });

  it("wires the pages to those panels", () => {
    const staff = readFileSync(resolve(import.meta.dirname, "../../pages/staff.tsx"), "utf8");
    const layout = readFileSync(resolve(import.meta.dirname, "../../components/layout.tsx"), "utf8");
    const orders = readFileSync(resolve(import.meta.dirname, "../../pages/orders.tsx"), "utf8");
    expect(staff).toContain("visibleStaffPanels");
    expect(staff).toContain("orders-section-");
    expect(staff).toContain('data-testid="orders-card-grid"');
    expect(staff).toContain("grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 items-start");
    expect(staff).toContain("button-begin-delivery-");
    expect(staff).toContain("order-card-uber-");
    expect(staff).not.toContain("BOARD_LANES");
    expect(staff).not.toContain("data-testid={`lane-");
    expect(layout).toContain('label: "Orders"');
    expect(layout).toContain('label: "Shift info"');
    expect(layout).toContain('mobileLabel: "Shift"');
    expect(layout).not.toContain('label: "Completed Orders"');
    expect(layout).toContain("View Orders");
    expect(layout).not.toContain("Shift / Queue");
    expect(orders).toContain("<StaffQueue />");
    expect(orders).toContain('"/orders/history"');
    expect(orders).toContain("No Current Orders");
    expect(orders).toContain("customerOrderIsCurrent");
  });
});
