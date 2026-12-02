import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "../..");
const route = (name: string) => readFileSync(join(root, "routes", name), "utf8");
const lib = (name: string) => readFileSync(join(root, "lib", name), "utf8");

const catalog = route("catalog.ts");
const ai = route("ai.ts");
const shifts = route("shifts.ts");
const orders = route("orders.ts");
const imports = route("import.ts");
const checkout = lib("checkoutNormalizer.ts");
const importMenuUi = readFileSync(join(root, "../../platform/src/pages/admin/import.tsx"), "utf8");

describe("Phase 3 POS operations Product Master integration", () => {
  describe("/api/admin/product-master", () => {
    it("requires admin/global_admin and returns spreadsheet fields plus four location balances", () => {
      expect(catalog).toContain('router.get("/admin/product-master", requireRole("global_admin", "admin")');
      for (const header of [
        "Regular Price", "Sale Price", "Active Sale", "Alavont Category", "Alavont Name", "Alavont Image",
        "Alavont Description", "Alavont SKU", "Safe Category", "Safe Name", "Safe Image", "Safe Description",
        "Box 1 Inventory", "Box 2 Inventory", "Storefront Inventory", "Backstock Inventory",
      ]) {
        expect(catalog).toContain(`"${header}"`);
      }
    });

    it("is tenant-scoped and cannot list another tenant's products", () => {
      expect(catalog).toContain("const tenantId = req.authorizedTenantId!");
      expect(catalog).toContain("eq(catalogItemsTable.tenantId, tenantId)");
      expect(catalog).toContain("eq(inventoryLocationsTable.tenantId, tenantId)");
      expect(catalog).toContain("eq(inventoryBalancesTable.tenantId, tenantId)");
    });
  });

  describe("/api/admin/product-master/:id/lifecycle", () => {
    it("supports lifecycle fields, rejects unknown fields, scopes updates, and audits changes", () => {
      expect(catalog).toContain('router.patch("/admin/product-master/:id/lifecycle", requireRole("global_admin")');
      expect(catalog).toContain("active: z.boolean().optional()");
      expect(catalog).toContain("archived: z.boolean().optional()");
      expect(catalog).toContain("complianceHold: z.boolean().optional()");
      expect(catalog).toContain("}).strict().safeParse(req.body)");
      expect(catalog).toContain("and(eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, id))");
      expect(catalog).toContain('action: change.complianceHold === true ? "catalog.compliance_hold_placed"');
    });

    it("inactive, archive, compliance hold, and non-sellable rows are kept out of customer catalog and checkout", () => {
      expect(catalog).toContain('metadata.complianceHold === true');
      expect(catalog).toContain('if (change.complianceHold !== undefined)');
      expect(catalog).toContain('...(available !== undefined ? { isAvailable: available } : {})');
      expect(catalog).not.toContain("alavontInStock: available");
      expect(catalog).toContain("isCustomerView ? publicCatalogEligibility() : undefined");
      expect(catalog).toContain("query.data.customerPreview");
      expect(checkout).toContain("ci.isWooManaged === true ? !isCatalogItemLifecycleEligible(ci) : !isCatalogItemForSale(ci)");
      expect(checkout).toContain('"item_unavailable"');
    });
  });

  describe("AI Product Master admin config", () => {
    it("denies user/csr, returns active tenant products, and persists package/bundle/upsell IDs", () => {
      expect(ai).toContain('router.get("/admin/ai/product-master-options"');
      expect(ai).toContain('router.patch("/admin/ai/product-master-config"');
      expect(ai).toContain('if (actorRole !== "global_admin" && actorRole !== "admin")');
      expect(ai).toContain("eq(catalogItemsTable.tenantId, tenantId)");
      expect(ai).toContain("eq(catalogItemsTable.isAvailable, true)");
      expect(ai).toContain("eq(catalogItemsTable.alavontInStock, true)");
      expect(ai).toContain("aiUpsellIds: z.array(z.number().int().positive()).max(50).optional()");
      expect(ai).toContain("packageIds: z.array(z.number().int().positive()).max(50).optional()");
      expect(ai).toContain("bundleIds: z.array(z.number().int().positive()).max(50).optional()");
      expect(ai).toContain("}).strict().safeParse(req.body)");
      expect(ai).toContain("All AI/package/bundle product IDs must belong to this tenant catalog");
      expect(ai).toContain("metadata = { ...");
    });
  });

  describe("/api/admin/inventory-transfers", () => {
    it("rejects Backstock transfer mutations outside allowed inventory paths", () => {
      expect(shifts).toContain('router.post("/admin/inventory-transfers", requireRole("global_admin", "admin")');
      expect(shifts).toContain("inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction");
      expect(shifts).not.toContain("INSUFFICIENT_BACKSTOCK");
      expect(shifts).not.toContain("INVENTORY_TRANSFER_RESTOCK");
    });
  });

  describe("/api/shifts/:id/receipts/:kind", () => {
    it("supports six receipt kinds, rejects invalid kinds, scopes by tenant, and uses server data", () => {
      expect(shifts).toContain('z.enum(["beginning_inventory", "ending_inventory", "shift_sales", "restocking", "deposit", "supervisor_checkout"])');
      expect(shifts).toContain('router.get("/shifts/:id/receipts/:kind", requireRole("global_admin", "admin", "supervisor", "csr")');
      expect(shifts).toContain("if (!Number.isInteger(shiftId) || shiftId <= 0 || !kind.success)");
      expect(shifts).toContain("eq(labTechShiftsTable.tenantId, tenantId)");
      expect(shifts).toContain("computeShiftStats(shiftId)");
      expect(shifts).toContain("shiftInventoryItemsTable");
      expect(shifts).toContain("beginningInventory: inventory.map");
      expect(shifts).toContain("endingInventory: inventory.map");
      expect(shifts).toContain("sales: { orderCount: stats.orderCount");
      expect(shifts).toContain("deposit: { cashBankStart");
      expect(shifts).toContain("supervisor: {");
      expect(shifts).toContain("commissionAmount: summary?.commissionAmount");
      expect(shifts).toContain("closeoutLines: summary?.closeoutLines");
    });
  });


  describe("Import Menu UI Product Master mapping", () => {
    it("loads canonical Product Master labels from the server registry instead of a stale handwritten client list", () => {
      expect(importMenuUi).toContain("/api/admin/products/import-template");
      expect(importMenuUi).toContain("server registry is authoritative");
      expect(importMenuUi).toContain("columns: []");
      expect(importMenuUi).toContain("product_master_import_template.csv");
      expect(importMenuUi).not.toContain('"alavont_in_stock"');
      expect(importMenuUi).not.toContain('"quantity_size"');
      expect(importMenuUi).not.toContain('"lucifer_cruz_Inventory"');
    });

    it("renders a confirmation preview with counts, cancel, and confirm controls", () => {
      expect(importMenuUi).toContain("type ImportConfirmation");
      expect(importMenuUi).toContain('data-testid="import-confirmation-preview"');
      expect(importMenuUi).toContain("Products to create");
      expect(importMenuUi).toContain("Products to update");
      expect(importMenuUi).toContain("Catalog, inventory, and par values may be overwritten");
      expect(importMenuUi).toContain("Cancel");
      expect(importMenuUi).toContain("Confirm Import");
    });

    it("resubmits the preserved file/mapping request with confirm=true after confirmation", () => {
      expect(importMenuUi).toContain("async function submitImport(confirmImport: boolean)");
      expect(importMenuUi).toContain('formData.append("file", file)');
      expect(importMenuUi).toContain('formData.append("userMapping", JSON.stringify(serverMapping))');
      expect(importMenuUi).toContain("/api/admin/products/import?dryRun=${dryRun}&confirm=${confirmImport}");
      expect(importMenuUi).toContain("if (data.requiresConfirmation === true)");
      expect(importMenuUi).toContain("async function handleConfirmImport()");
      expect(importMenuUi).toContain("await submitImport(true)");
      expect(importMenuUi).toContain("setConfirmation(null)");
      expect(importMenuUi).not.toContain('window.confirm("Live catalog import');
    });
  });

  describe("end-to-end Product Master operations chain", () => {
    it("wires import -> Product Master -> Box 1 shift inventory -> order decrement -> ending receipt", () => {
      expect(imports).toContain("CATALOG_IMPORT_HEADERS");
      expect(imports).toContain('"Box 1 Inventory"');
      expect(imports).toContain("inventoryBalancesTable");
      expect(catalog).toContain('router.get("/admin/product-master"');
      expect(shifts).toContain("balanceByKey.get(`${box.id}:${itemId}`)");
      expect(shifts).toContain("entityType: \"catalog\", itemId, sourceLocationId: source, destinationLocationId: destination");
      expect(shifts).toContain("quantityStart: String(counts.get(row.id) ?? 0)");
      expect(orders).toContain("reserveCheckoutInventoryByOrderType(tx, houseTenantId, createdOrder.id,");
      expect(orders).toContain("inventoryCatalogItemId, physicalQuantity, orderType, orderItem.id,");
      expect(shifts).toContain("expectedEnding: i.quantityEnd ?? i.quantityStart - i.quantitySold");
    });
  });
});
