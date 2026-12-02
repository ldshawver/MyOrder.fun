import { describe, expect, it } from "vitest";
import { renderInventoryLocationReport, type InventoryLocationReport } from "../inventoryLocationReport";

const report: InventoryLocationReport = {
  generatedAt: "2026-11-29T18:23:00.000Z",
  locations: [{
    name: "Box <East>",
    lastCsr: "Jamie & Morgan",
    inventory: [{ number: 42, name: "Supply <script>", quantity: null, par: 0 }],
    operational: [{ number: 9, name: "Tape", quantity: "1.200000", par: "2.500000" }],
  }],
};

describe("location inventory print layouts", () => {
  it("fits receipt paper and preserves the difference between zero and an uncounted item", () => {
    const html = renderInventoryLocationReport(report, false);
    expect(html).toContain("Brightek POS80");
    expect(html).toContain("width: 72mm");
    expect(html).toContain("<strong>#42</strong> Supply &lt;script&gt;");
    expect(html).toContain('<td><strong>Not counted</strong></td><td class="par">0</td>');
    expect(html).toContain('<td><strong>1.2</strong></td><td class="par">2.5</td>');
    expect(html).toContain("Last CSR: Jamie &amp; Morgan");
    expect(html).toContain("Box &lt;East&gt;");
    expect(html).toContain("Run:");
  });

  it("formats all locations for letter paper and labels missing CSR history", () => {
    const html = renderInventoryLocationReport({
      ...report,
      locations: [...report.locations, { name: "Backstock", lastCsr: null, inventory: [], operational: [] }],
    }, true);
    expect(html).toContain("size: letter portrait");
    expect(html).toContain("Brother laser");
    expect(html).toContain("Backstock");
    expect(html).toContain("Last CSR: No CSR shift recorded");
  });
});
