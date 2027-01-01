import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../../..");
const platformRoot = resolve(repoRoot, "artifacts/platform/src");
const apiRoot = resolve(repoRoot, "artifacts/api-server/src");

function src(path: string): string {
  return readFileSync(resolve(repoRoot, path), "utf8");
}
function platform(path: string): string {
  return readFileSync(resolve(platformRoot, path), "utf8");
}
function api(path: string): string {
  return readFileSync(resolve(apiRoot, path), "utf8");
}

// The controller independently pins the reviewed source, tree and images.
const releaseIdentity = src("deploy/production-release.mjs").match(
  /export const APPROVED_RELEASE = Object\.freeze\(\{\s*sha: "([a-f0-9]{40})",\s*tree: "([a-f0-9]{40})"/,
);
if (!releaseIdentity) throw new Error("Production controller is missing a pinned release identity");
const approvedProduction = { sha: releaseIdentity[1]!, tree: releaseIdentity[2]! };

function productionPinGuard(workflow: string): string {
  const globalEnv = workflow.match(/^env:\n((?:[ \t]+.*\n|\n)*)/m)?.[1] ?? "";
  for (const [key, value] of [
    ["PINNED_RELEASE_SHA", approvedProduction.sha],
    ["PINNED_RELEASE_TREE", approvedProduction.tree],
  ]) {
    expect(globalEnv.match(new RegExp(`^  ${key}: ([a-f0-9]{40})$`, "gm"))).toEqual([`  ${key}: ${value}`]);
    // Reject shadowed pins at job, step, or shell scope.
    expect(workflow.match(new RegExp(`\\b${key}\\s*[:=]`, "g"))).toHaveLength(1);
  }
  const guard = workflow.match(/ {6}- name: Verify frozen release identity\n {8}shell: bash\n {8}run: \|\n((?: {10}.*\n|\n)*)/)?.[1];
  expect(guard, "the actual release-identity enforcement step must exist").toBeTruthy();
  const script = guard!.split("\n").map(line => line.replace(/^ {10}/, "")).join("\n").trim();
  expect(script).toBe([
    "set -euo pipefail",
    'test "$(git rev-parse HEAD)" = "${RELEASE_SHA}"',
    'test "$(git rev-parse HEAD^{tree})" = "${RELEASE_TREE}"',
    'test "${RELEASE_SHA}" = "${PINNED_RELEASE_SHA}"',
    'test "${RELEASE_TREE}" = "${PINNED_RELEASE_TREE}"',
  ].join("\n"));
  return script;
}

describe("MyOrder.fun navigation and editor consolidation", () => {
  const layout = platform("components/layout.tsx");
  const app = platform("App.tsx");
  const routesIndex = api("routes/index.ts");

  it("removes unrelated LUXit/MyPayLink navigation and routes", () => {
    for (const forbidden of ["SMS & Calls", "Phone & SMS", "Document Hub", "Contractor Hub"]) {
      expect(layout).not.toContain(forbidden);
      expect(app).not.toContain(forbidden.replaceAll(" ", ""));
    }
    expect(layout).not.toContain("SMS & Calls");
    expect(layout).not.toContain("Contractor Hub");
    expect(layout).not.toContain("Document Hub");
    expect(app).not.toContain('path="/document-hub"');
    expect(app).not.toContain('path="/contractor-hub"');
    expect(app).not.toContain('path="/admin/communications"');
    expect(app).not.toContain('path="/communications"');
    expect(app).not.toContain("public-contract-sign");
    expect(app).not.toContain("contractor-hub");
    expect(app).not.toContain("document-hub");
    expect(routesIndex).not.toContain("contractor-hub");
    expect(routesIndex).not.toContain("document-hub");
    expect(routesIndex).not.toContain("proposalsRouter");
  });

  it("uses Settings and one Receipts & Printers nav entry", () => {
    expect(layout).toContain('label: "Settings"');
    const receiptLinks = layout.match(/label:\s*"Receipts & Printers"/g) ?? [];
    expect(receiptLinks.length).toBeGreaterThanOrEqual(1);
    expect(layout).not.toContain('label: "Receipt Templates"');
    expect(layout).not.toContain('label: "Reprint Receipts"');
    expect(layout).not.toContain('label: "WooCommerce"');
    expect(layout).not.toContain('label: "Integrations"');
    expect(layout).toContain('href: "/staff/orders", label: "Orders"');
    expect(layout).toContain('href: "/orders"');
    expect(app).toContain('path="/staff/orders"');
    expect(layout).toContain('{ href: "/cart", label: isCustomer ? "My Cart" : "Cart"');
    expect(app).toContain('path="/cart" component={NewOrder}');
    expect(app).toContain('path="/orders/new" component={LegacyCartRedirect}');
  });

  it("removes the redundant web-editor launch page while retaining the separate visual editor", () => {
    const app = platform("App.tsx");
    const layout = platform("components/layout.tsx");
    expect(app).not.toContain('path="/admin/web-editor"');
    expect(layout).not.toContain('href: "/admin/web-editor"');
    expect(app).toContain('path="/admin/visual-editor"');
    expect(layout).toContain('href: "/admin/visual-editor"');
  });
});

describe("catalog/inventory/par/order source of truth", () => {
  it("inventory balance edit endpoints hard-error outside bootstrap/importer/checkout", () => {
    const inventory = api("routes/inventory.ts");
    const balances = api("lib/inventoryBalances.ts");
    expect(inventory).toContain("inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction");
    expect(inventory).toContain('router.patch(\n  "/admin/inventory/balance/:productId/:locationId"');
    expect(inventory).toContain('router.post(\n  "/admin/inventory/ensure-balances"');
    expect(balances).toContain("use ensureAllInventoryRowsExistForTenant");
  });

  it("catalog and shift admin routes reject inventory balance mutation outside allowed paths", () => {
    const catalog = api("routes/catalog.ts");
    const shifts = api("routes/shifts.ts");
    expect(catalog).toContain("inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction");
    expect(catalog).not.toContain("quantityOnHand: String(stockQuantity)");
    expect(shifts).toContain("inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction");
    expect(shifts).toContain('router.patch(\n  "/admin/inventory-balances/:id"');
    expect(shifts).not.toContain("await db.update(inventoryBalancesTable).set(update)");
  });

  it("order creation decrements inventory balances and syncs catalog inventory fields", () => {
    const orders = api("routes/orders.ts");
    expect(orders).toContain("db.transaction");
    expect(orders).toContain("order = await db.transaction(async (tx) => {");
    expect(orders).toContain("insert(ordersTable)");
    expect(orders).toContain("insert(orderItemsTable)");
    expect(orders).toContain("reserveCheckoutInventoryByOrderType(tx, houseTenantId, createdOrder.id,");
    expect(orders).toContain("const shouldReserveInventory = true;");
    expect(orders).not.toContain('routing.routeSource === "active_csr" && targetLocationId != null');
    expect(orders).toContain("inspectCheckoutInventoryAvailability(tx, houseTenantId, inventoryCatalogItemId)");
    expect(orders).toContain("inventoryCatalogItemId, physicalQuantity, orderType, orderItem.id,");
    expect(orders).toContain("confirmInventoryReservationsForOrder(tx, houseTenantId, createdOrder.id,");
    expect(api("lib/inventoryReservations.ts")).toContain("FOR UPDATE OF ib");
    expect(api("lib/inventoryReservations.ts")).toContain("status = 'reserved'");
    expect(api("lib/inventoryReservations.ts")).toContain("expires_at > now()");
    expect(api("lib/inventoryAuthority.ts")).toContain("DIRECT INVENTORY WRITE BLOCKED — USE inventoryAuthority");
    expect(api("lib/inventoryAuthority.ts")).toContain("collectInventoryReconcileReport");
    expect(api("lib/inventoryKernel.ts")).toContain("executeTransaction");
    expect(api("lib/inventoryKernel.ts")).toContain("replayInventoryTransaction");
    expect(api("lib/inventoryKernel.ts")).toContain("inventory_transaction_log");
    expect(api("lib/inventoryReservations.ts")).toContain("reservationIdempotencyKey");
    expect(api("routes/inventory.ts")).toContain('"/admin/inventory/reconcile-report"');
    expect(api("routes/inventory.ts")).toContain('"/admin/inventory/transaction/:id"');
    expect(api("lib/inventoryBalances.ts")).toContain('WALK_IN: ["Storefront", "CSR Sales Box 1", "CSR Sales Box 2", "Backstock"]');
    expect(api("lib/inventoryBalances.ts")).toContain('CSR: ["CSR Sales Box 1", "CSR Sales Box 2", "Storefront", "Backstock"]');
    expect(api("lib/inventoryBalances.ts")).toContain('ONLINE: ["Backstock", "Storefront", "CSR Sales Box 1", "CSR Sales Box 2"]');
    expect(api("lib/inventoryBalances.ts")).toContain("[POS_INVENTORY_DEBUG] allocated inventory exceeds Backstock primary stock");
    expect(orders).toContain('action: "INVENTORY_DEDUCTED"');
    expect(orders).toContain("locationUsed: used.locationName");
    expect(orders).toContain("remainingStock: used.remainingStock");
    expect(orders).not.toContain("GREATEST(${inventoryBalancesTable.quantityOnHand} -");
    expect(orders).toContain("InsufficientInventoryError");
    expect(orders).toContain("throw new InsufficientInventoryError(");
    expect(orders).toContain('error: "Insufficient inventory"');
    expect(orders).toContain("await tx.execute(sql`");
    expect(orders).toContain("UPDATE catalog_items");
    expect(orders).toContain("stock_quantity = COALESCE");
    expect(orders).toContain("inventory_amount = COALESCE");
    expect(orders).toContain("WHERE tenant_id = ${houseTenantId}");
    expect(orders).toContain('eq(labTechShiftsTable.status, "active")');
    expect(orders).toContain("inventoryLocationNameForBoxAssignment");
    expect(orders).toContain("eq(inventoryLocationsTable.name, locationName)");
    expect(orders).toContain("eq(inventoryLocationsTable.tenantId, houseTenantId)");
    expect(api("lib/inventoryBalances.ts")).toContain("sellableInventoryBalancePredicate(tenantId)");
    expect(orders).toContain("originalCatalogItemId");
    expect(platform("pages/admin/inventory.tsx")).toContain("Primary Stock");
    expect(platform("pages/admin/inventory.tsx")).toContain("Allocated / Held Stock");
    expect(platform("pages/order-detail.tsx")).toContain("Pulled from");
  });



  it("routes physical inventory writes through the canonical movement service", () => {
    const authority = api("lib/inventoryAuthority.ts");
    expect(authority).toContain("DIRECT INVENTORY WRITE BLOCKED — USE inventoryAuthority");
    expect(authority).toContain("upsertInventoryBalanceThroughAuthority");
    expect(authority).toContain("deductInventoryBalanceThroughAuthority");
    expect(authority).toContain("bootstrapMissingInventoryBalancesThroughAuthority");
    expect(api("lib/inventoryKernel.ts")).toContain("assertKernelCatalogItemId");

    const bypassPattern = /update\(inventoryBalancesTable\)|insert\(inventoryBalancesTable\)|INSERT INTO inventory_balances|UPDATE inventory_balances|DELETE FROM inventory_balances|quantityOnHand:\s*sql/;
    for (const [label, content] of [
      ["inventoryReservations", api("lib/inventoryReservations.ts")],
      ["inventoryBalances", api("lib/inventoryBalances.ts")],
      ["importRoute", api("routes/import.ts")],
      ["bootstrapScript", src("scripts/src/bootstrap-inventory.ts")],
      ["duplicateRepairMigration", src("lib/db/drizzle/0026_repair_duplicate_catalog_items.sql")],
    ] as const) {
      expect(content, `${label} must not write inventory_balances outside inventoryAuthority`).not.toMatch(bypassPattern);
    }

    expect(api("lib/inventoryReservations.ts")).toContain("postInventoryMovement");
    expect(api("routes/import.ts")).toContain("postImportedInventoryBalanceCorrection");
    expect(api("lib/inventoryMovementLedger.ts")).toContain("INSERT INTO inventory_movements");
    expect(api("lib/inventoryBalances.ts")).toContain("bootstrapMissingInventoryBalancesThroughAuthority");
  });

  it("awaits converted checkout snapshot construction before order metadata and persistence use it", () => {
    const orders = api("routes/orders.ts");
    expect(orders).toContain("const preview = await buildConversionPreview(normalizedLines, body.data.confirmation);");
    expect(orders).toContain("confirmedAt: preview.confirmation.confirmedAt");
    expect(orders).toContain("total: preview.pricingSnapshot.total");
    expect(orders).toContain("const conversionSnapshotForOrder = isConversionPreviewSnapshot(conversionSnapshot)");
    expect(orders).toContain(": await buildConversionPreview(normalizedLines, {");
    expect(orders).not.toContain("conversionSnapshot as ReturnType<typeof buildConversionPreview>");
  });

  it("order creation denies cross-tenant catalog IDs before inventory decrement", () => {
    const orders = api("routes/orders.ts");
    expect(orders).toContain("One or more catalog items were not found for this tenant");
    expect(orders).toContain("inArray(catalogItemsTable.id, normalizedCatalogIds)");
    expect(orders).toContain("eq(catalogItemsTable.tenantId, houseTenantId)");
  });
  it("surfaces orphan balances but rejects quarantine/classification mutations", () => {
    const inventory = api("routes/inventory.ts");
    const balances = api("lib/inventoryBalances.ts");
    const dbSchema = src("lib/db/src/schema/shifts.ts");
    const platformInventory = platform("pages/admin/inventory.tsx");

    expect(dbSchema).toContain('inventoryKind: text("inventory_kind")');
    expect(dbSchema).toContain('isSellable: boolean("is_sellable")');
    expect(dbSchema).toContain('quarantinedAt: timestamp("quarantined_at"');
    expect(balances).toContain("getOrphanInventoryBalanceReport");
    expect(balances).toContain("sellableInventoryBalancePredicate");
    expect(balances).toContain("non_sellable_supply");
    expect(inventory).toContain('"/admin/inventory/orphans"');
    expect(inventory).toContain("inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction");
    expect(platformInventory).toContain("Inventory quarantine report");
  });

});

describe("authenticated CSR claim client contract", () => {
  const staff = platform("pages/staff.tsx");
  const fulfillmentActions = platform("lib/staffFulfillmentAction.ts");
  const detail = platform("pages/order-detail.tsx");

  it("sends an identity-free claim once, surfaces errors, and refreshes affected state", () => {
    expect(staff).toContain("if (loading !== null) return;");
    expect(staff).toContain("staffFulfillmentAction(order.id, status, isAdmin)");
    expect(fulfillmentActions).toContain('endpoint: `/api/orders/${orderId}/claim`, body: {}');
    expect(fulfillmentActions).toContain('STAFF_FULFILLMENT_STATUSES = ["in_progress", "ready", "completed"]');
    expect(staff).toContain("body?.error ?? `Request failed with HTTP ${res.status}`");
    expect(staff).toContain('data-testid={`claim-message-${order.id}`}');
    for (const key of ["shiftQueueOrders", "generalQueueOrders", "csrAssignedOrders", "queueCounts", "activeAssignment", "getCurrentShift", "getOrder"]) {
      expect(staff).toContain(`["${key}"]`);
    }
  });

  it("does not swallow reassignment option or mutation failures", () => {
    expect(detail).toContain("Could not load eligible shifts");
    expect(detail).toContain("if (!response.ok)");
    expect(detail).toContain("responseBody?.error");
    expect(detail).toContain("{c.label}");
    expect(detail).toContain('role={routingMessage.kind === "error" ? "alert" : "status"}');
  });
});

describe("receipts and deploy workflow", () => {
  it("centralizes receipt and printer sections", () => {
    const receipts = platform("pages/admin/receipts.tsx");
    for (const label of ["Receipts & Printers", "Printers", "Bridges", "Routing", "Receipt Layout", "Automatic Printing", "Test Printing", "Reprint Receipts"]) {
      expect(receipts).toContain(label);
    }
    expect(receipts).toContain("aria-selected={activeTab === key}");
    expect(receipts).toContain("<RegisteredPrintAdmin mode={activeTab} />");
    const checkout = platform("pages/new-order.tsx");
    expect(checkout).toContain("grid grid-cols-1 lg:grid-cols-2 gap-6 items-start");
    expect(checkout).toContain("Optional Zappy suggestions");
    expect(checkout).not.toContain("Receipt Cart");
  });

  it("keeps restrictive catch-all admin routers after feature routers", () => {
    const routesIndex = api("routes/index.ts");
    expect(routesIndex.indexOf("router.use(inventoryRouter)")).toBeLessThan(routesIndex.indexOf("router.use(auditRouter)"));
    expect(routesIndex.indexOf("router.use(adminPrintersRouter)")).toBeLessThan(routesIndex.indexOf("router.use(adminRouter)"));
    expect(routesIndex.indexOf("router.use(aiRouter)")).toBeLessThan(routesIndex.indexOf("router.use(auditRouter)"));
  });

  it("uses Tailscale-only production SSH with pinned host keys", () => {
    const deploy = src(".github/workflows/deploy.yml");
    for (const required of [
      "VPS_KNOWN_HOSTS",
      "VPS_TAILSCALE_HOST: 100.85.15.43",
      "Verify Tailscale route to production SSH",
      "tags: tag:github-actions",
      "StrictHostKeyChecking=yes",
      "HostKeyAlias=${VPS_SSH_HOST_KEY_ALIAS}",
      "production_confirmation:",
      "environment: production",
      "production-release.mjs",
      "release_sha:",
      "release_tree:",
      "RELEASE_BASE_SHA: 68bcdf9f776a46a79a65d4a8680534e99e1919fd",
      "RELEASE_BASE_TREE: 62b17c618a039694e9208f32b0c5ec61f733d644",
      "RELEASE_SHA: ${{ inputs.release_sha }}",
      "RELEASE_TREE: ${{ inputs.release_tree }}",
      "git merge-base --is-ancestor",
      "MYORDER-RELEASE-IDENTITY.json",
    ]) {
      expect(deploy).toContain(required);
    }
    expect(deploy).toContain("uses: tailscale/github-action@v4");
    expect(deploy).toContain("oauth-client-id: ${{ secrets.TS_OAUTH_CLIENT_ID }}");
    expect(deploy).toContain("oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}");
    expect(deploy).toContain('nc -z -w 5 "${VPS_TAILSCALE_HOST}" "${VPS_PORT}"');
    expect(deploy).toContain('ssh-keygen -F "${VPS_SSH_HOST_KEY_ALIAS}" -f ~/.ssh/known_hosts');
    for (const forbidden of [
      "VPS_HOST_FALLBACK",
      "StrictHostKeyChecking=accept-new",
      "Primary VPS_HOST failed",
      "Trying fallback",
      "Select reachable VPS host",
      "ssh-keyscan",
    ]) {
      expect(deploy).not.toContain(forbidden);
    }
    expect(deploy).not.toMatch(/docker compose down/);
    expect(deploy).not.toContain("/root/lux-email-bot");
    expect(deploy).not.toContain("luxit.service");
  });

  it("resolves production pins to the exact approved controller identity and enforces both", () => {
    const script = productionPinGuard(src(".github/workflows/deploy.yml"));
    // Execute the real workflow guard with only Git identity reads stubbed.
    const gitStub = `git() {
      case "$*" in
        "rev-parse HEAD") printf '%s\\n' "$MOCK_HEAD" ;;
        "rev-parse HEAD^{tree}") printf '%s\\n' "$MOCK_TREE" ;;
        *) return 2 ;;
      esac
    }\n`;
    const baseline = {
      RELEASE_SHA: approvedProduction.sha, RELEASE_TREE: approvedProduction.tree,
      PINNED_RELEASE_SHA: approvedProduction.sha, PINNED_RELEASE_TREE: approvedProduction.tree,
      MOCK_HEAD: approvedProduction.sha, MOCK_TREE: approvedProduction.tree,
    };
    const run = (overrides: Partial<typeof baseline>) => {
      const result = spawnSync("bash", ["-c", gitStub + script], {
        env: { PATH: process.env.PATH, ...baseline, ...overrides }, encoding: "utf8", timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      return result.status;
    };
    expect(run({})).toBe(0);
    for (const overrides of [
      { RELEASE_SHA: "a".repeat(40) },
      { RELEASE_TREE: "b".repeat(40) },
      { MOCK_HEAD: "c".repeat(40) },
      { MOCK_TREE: "d".repeat(40) },
      { RELEASE_SHA: "a".repeat(40), MOCK_HEAD: "a".repeat(40) },
      { RELEASE_TREE: "b".repeat(40), MOCK_TREE: "b".repeat(40) },
      { PINNED_RELEASE_SHA: "" },
      { PINNED_RELEASE_TREE: "" },
    ]) expect(run(overrides)).not.toBe(0);
  });

  it("rejects changed, missing, shadowed, or unenforced production pins", () => {
    const deploy = src(".github/workflows/deploy.yml");
    for (const key of ["SHA", "TREE"]) {
      const variable = `PINNED_RELEASE_${key}`;
      const value = key === "SHA" ? approvedProduction.sha : approvedProduction.tree;
      const check = `test "\${RELEASE_${key}}" = "\${${variable}}"`;
      for (const changed of [
        deploy.replace(`${variable}: ${value}`, `${variable}: ${"f".repeat(40)}`),
        deploy.replace(`  ${variable}: ${value}\n`, ""),
        deploy.replace("    env:\n", `    env:\n      ${variable}: ${value}\n`),
        deploy.replace(check, "true"),
        deploy.replace(check, check + " || true"),
      ]) expect(() => productionPinGuard(changed)).toThrow();
    }
  });

  it("repo audit delegates committed secret value detection to the script", () => {
    const workflow = src(".github/workflows/repo-audit.yml");
    const auditScript = src("scripts/audit-secrets.sh");
    expect(workflow).toContain("bash scripts/audit-secrets.sh");
    expect(workflow).not.toContain("grep -R");
    expect(auditScript).toContain("git ls-files");
    expect(auditScript).toContain(".env.example");
    expect(auditScript).toContain("deploy/docker-compose.yml");
    expect(auditScript).toContain(".github/workflows/repo-audit.yml");
    expect(auditScript).toContain("process.env");
    expect(auditScript).toContain("is_placeholder()");
    expect(auditScript).toContain("looks_real_secret()");
    expect(auditScript).toContain("Secret audit failed. Real-looking committed secret values were found");
    expect(auditScript).toContain("OPENAI_API_KEY)");
    expect(auditScript).toContain("DATABASE_URL)");
    expect(auditScript).toContain("postgres(ql)?://");
  });
});

describe("POS order closeout cash-bank safeguards", () => {
  const orders = api("routes/orders.ts");
  const orderDetail = platform("pages/order-detail.tsx");

  it("exposes accountable cash closeout without bypassing canonical card or credit flows", () => {
    expect(orders).toContain('paymentMethod: z.literal("cash")');
    expect(orderDetail).toContain("Close as Cash Paid");
    expect(orderDetail).toContain("Trusted amount due");
    expect(orderDetail).toContain("Calculated change");
    expect(orderDetail).toContain("PayPalCheckoutButton");
    expect(orderDetail).toContain("Apply Customer Credit");
  });

  it("closes out cash in a transaction without trusting client box totals", () => {
    expect(orders).toContain('await db.transaction(async (tx) => {');
    expect(orders).toContain("await tx.execute(sql`select pg_advisory_xact_lock");
    expect(orders).toContain("moneyToCents(order.remainingTenderAmount ?? order.total)");
    expect(orders).toContain("amountTendered: (tenderedCents / 100).toFixed(2)");
    expect(orders).toContain("generalQueueSessionId: session?.id ?? null");
    expect(orders).toContain("CASH_CLOSEOUT_COMPLETED");
    expect(orders).not.toContain("cashBankEnd: req.body");
    expect(orders).not.toContain("boxAssignmentId: req.body");
  });

  it("requires CSR ownership or general queue access before closeout", () => {
    expect(orders).toContain("const assignedToActor = order.assignedCsrUserId === actor.id");
    expect(orders).toContain("Only the assigned CSR may close this order for cash");
    expect(orders).toContain("Claim this General Queue order before accepting cash");
    expect(orders).toContain("Join the active General Queue cash session before accepting cash");
  });
});

describe("shift wording compatibility", () => {
  const staff = platform("pages/staff.tsx");
  const shifts = api("routes/shifts.ts");

  it("uses commission-safe Start Shift / End Shift UI copy while retaining backend route compatibility", () => {
    expect(staff).toContain("Start Shift");
    expect(staff).toContain("End Shift");
    expect(staff).toContain('"/api/shifts/clock-in"');
    expect(staff).toContain('"/api/shifts/clock-out"');
    expect(shifts).toContain('"/shifts/clock-in"');
    expect(shifts).toContain('"/shifts/clock-out"');
  });
});

describe("role permission route integration", () => {
  const routesIndex = api("routes/index.ts");
  const rolePermissions = api("routes/role-permissions.ts");

  it("mounts the tenant-scoped role permission router without falling back to the legacy duplicate mount", () => {
    expect(routesIndex).toContain('import rolePermissionsRouter from "./role-permissions"');
    expect(routesIndex).toContain("router.use(rolePermissionsRouter)");
    expect(routesIndex).not.toContain('import permissionsRouter from "./permissions"');
    expect(routesIndex).not.toContain("router.use(permissionsRouter)");
  });

  it("keeps role permission APIs scoped, strict, permission-gated, and audit logged", () => {
    expect(rolePermissions).toContain("router.use(requireAuth, loadDbUser, requireDbUser, requireApproved)");
    expect(rolePermissions).toContain('requirePermission("users.manage_permissions")');
    expect(rolePermissions).toContain(".strict()");
    expect(rolePermissions).toContain("Tenant admins cannot modify another tenant's permissions");
    expect(rolePermissions).toContain("Tenant admins cannot edit global_admin permissions");
    expect(rolePermissions).toContain("Tenant admins cannot grant platform permissions");
    expect(rolePermissions).toContain("permissionAuditLogsTable");
  });
});

describe("admin/POS/security cleanup regressions", () => {
  it("repairs orders shift-routing schema drift before shift routes run", () => {
    const shifts = api("routes/shifts.ts");
    const migration = src("lib/db/drizzle/0027_orders_shift_schema_drift.sql");
    expect(shifts).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "assigned_shift_id"');
    expect(shifts).toContain('CREATE INDEX IF NOT EXISTS "orders_assigned_shift_idx"');
    expect(shifts).toContain("router.use(async (_req, res, next) =>");
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "assigned_shift_id" integer');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "assigned_csr_user_id" integer');
    expect(migration).toContain('CREATE INDEX IF NOT EXISTS "orders_assigned_shift_idx"');
    expect(migration.replace(/^--.*$/gm, "")).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP)\b/i);
  });

  it("repairs orders lifecycle schema drift before shift current and clock-in can query orders", () => {
    const shifts = api("routes/shifts.ts");
    expect(shifts).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz');
    expect(shifts).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz');
    expect(shifts).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz');
    expect(shifts).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz');
    expect(shifts).toContain('CREATE INDEX IF NOT EXISTS "orders_archived_at_idx"');
    expect(shifts).toContain('CREATE INDEX IF NOT EXISTS "orders_voided_at_idx"');
    expect(shifts).toContain('CREATE INDEX IF NOT EXISTS "orders_cancelled_at_idx"');
    expect(shifts).toContain('CREATE INDEX IF NOT EXISTS "orders_completed_at_idx"');
    expect(shifts).toContain('"/shifts/current"');
    expect(shifts).toContain('"/shifts/clock-in"');
  });

  it("repairs orders lifecycle schema drift before shift queue orders can query orders", () => {
    const queue = api("routes/shift-queue.ts");
    expect(queue).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz');
    expect(queue).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz');
    expect(queue).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz');
    expect(queue).toContain('ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz');
    expect(queue).toContain('CREATE INDEX IF NOT EXISTS "orders_archived_at_idx"');
    expect(queue).toContain('router.get("/shift-queue/orders"');
    const queueFilter = queue.slice(queue.indexOf("const activeQueueOrder"), queue.indexOf("async function"));
    expect(queueFilter).not.toContain("ordersTable.paymentStatus");
    const cards = src("artifacts/platform/src/pages/orders.tsx");
    expect(cards).toContain('order.paymentStatus === "paid"');
    expect(cards).toContain("Awaiting verified payment");
  });

  it("repairs missing shift_routing_config and falls back when tenant row is absent", () => {
    const migration = src("lib/db/drizzle/0029_shift_routing_config_repair.sql");
    const orderRouting = api("lib/orderRouting.ts");
    const shifts = api("routes/shifts.ts");
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS "shift_routing_config"');
    for (const column of ["id", "tenant_id", "allow_multiple_active_shifts", "routing_strategy", "approved_by_user_id", "approved_at", "reason", "created_at", "updated_at"]) {
      expect(migration).toContain(`"${column}"`);
    }
    expect(migration).toContain("DEFAULT 'round_robin'");
    expect(migration).toContain("default system fallback");
    expect(migration).toContain('CREATE INDEX IF NOT EXISTS "shift_routing_config_tenant_idx"');
    expect(orderRouting).toContain("ensureShiftRoutingConfigSchema");
    expect(orderRouting).toContain("approved?.routingStrategy ?? rule");
    expect(shifts).toContain('CREATE TABLE IF NOT EXISTS "shift_routing_config"');
    expect(migration.replace(/^--.*$/gm, "")).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP)\b/i);
  });

  it("separates admin conversion preview from customer-safe receipt copy", () => {
    const orders = api("routes/orders.ts");
    const newOrder = platform("pages/new-order.tsx");
    expect(orders).toContain("originalInternalName: line.catalog_display_name");
    expect(newOrder).toContain(">Before<");
    expect(newOrder).toContain(">After<");
    expect(newOrder).toContain("converted?.customerSafeName ?? converted?.displayName ?? item.name");
    expect(newOrder).not.toContain("Safe Category:");
  });

  it("includes an idempotent non-destructive migration for orders lifecycle columns", () => {
    const migration = src("lib/db/drizzle/0028_orders_lifecycle_schema_drift.sql");
    for (const column of ["archived_at", "archived_by_user_id", "voided_at", "voided_by_user_id", "cancelled_at", "cancelled_by_user_id", "completed_at", "completed_by_user_id"]) {
      expect(migration).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
    }
    for (const indexName of ["orders_archived_at_idx", "orders_voided_at_idx", "orders_cancelled_at_idx", "orders_completed_at_idx"]) {
      expect(migration).toContain(`CREATE INDEX IF NOT EXISTS "${indexName}"`);
    }
    expect(migration).toContain("Rollback notes only");
    expect(migration.replace(/^--.*$/gm, "")).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP)\b/i);
  });

  it("requires explicit CSR setup acknowledgements before clock-in", () => {
    const shifts = api("routes/shifts.ts");
    const staff = platform("pages/staff.tsx");
    expect(shifts).toContain('Clock-in requires WiFi, printer, and pickup/location acknowledgements');
    expect(staff).toContain('I confirm WiFi is working');
    expect(staff).toContain('I confirm printer is available');
    expect(staff).toContain('I confirm pickup/location is set');
    const clockIn = staff.slice(staff.indexOf("function ClockInPanel"), staff.indexOf('data-testid="button-clock-in"'));
    expect(clockIn).toMatch(/disabled=\{clocking[^\n]*!validCashBank[^\n]*!mandatoryChecksComplete[^\n]*!inventoryAgreed/);
    expect(clockIn).toContain("On hand:");
    expect(clockIn).not.toMatch(/row\.(menuPrice|payoutPrice)/);
  });

  it("keeps featured AI products admin-only and blocks non-admin callers", () => {
    const settings = api("routes/settings.ts");
    expect(settings).toContain('router.put("/admin/concierge/promoted", requireRole("global_admin", "admin"');
    expect(settings).not.toContain('router.put("/admin/concierge/promoted", requireRole("global_admin", "admin", "supervisor"');
  });

  it("uses a server-owned Uber quote for personal delivery and enforces the 2-mile limit", () => {
    const orders = api("routes/orders.ts");
    expect(orders).toContain('csrDeliveryDistanceMiles > 2');
    expect(orders).toContain('CSR personal delivery is only available within 2 miles');
    expect(orders).toContain('explicitDeliveryMethod === "uber_direct" || isCsrDelivery');
    expect(orders).toContain('const deliveryFee = (trustedUberQuote?.feeCents ?? 0) / 100 + (trustedCarrierQuote?.feeCents ?? 0) / 100');
    expect(orders).not.toContain('BigInt(dollarsToCents(subtotal)) * 3n');
  });


  it("documents that this PR is partial and does not complete POS import operations", () => {
    const notes = src("docs/admin-pos-security-supporting-pr-notes.md");
    expect(notes).toContain("partial supporting admin/POS/security regression PR");
    expect(notes).toContain("importer-side duplicate Product Master repair");
    expect(notes).toContain("35-row Product Master import creates 140 `inventory_balances` rows");
    expect(notes).toContain("must not be used to mark POS operational by itself");
  });

  it("adds privacy copy/print/background deterrence on protected screens", () => {
    const sensitive = platform("components/privacy/SensitiveScreen.tsx");
    expect(sensitive).toContain('copy_blocked');
    expect(sensitive).toContain('beforeprint');
    expect(sensitive).toContain('sensitive_screen_hidden_on_blur');
    expect(sensitive).toContain('route ??');
  });
});
