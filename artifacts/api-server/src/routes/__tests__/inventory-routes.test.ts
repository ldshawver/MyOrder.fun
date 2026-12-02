/**
 * Inventory route JSON-contract tests
 *
 * Asserts that the two endpoints the admin Inventory page calls always return
 * `application/json`, never an HTML stack trace or SPA fallback page:
 *
 *   GET  /api/admin/inventory
 *   POST /api/admin/inventory-template/seed
 *
 * Covers both the happy path and a forced-error path (db throws). The forced
 * error must propagate through the same global JSON error handler used by the
 * production app (see app.ts) so the frontend's `await res.json()` never
 * crashes on `Unexpected token '<'`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express, { type ErrorRequestHandler, type Router } from "express";
import supertest from "supertest";

let mockUserId: string | null = "admin-clerk-id";

vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getAuth: vi.fn(() => (mockUserId ? { userId: mockUserId } : {})),
}));

const makeChain = (resolved: unknown[]): Record<string, unknown> => {
  const promise = Promise.resolve(resolved) as unknown as Record<string, unknown>;
  promise.limit = () => Promise.resolve(resolved);
  promise.orderBy = () => Promise.resolve(resolved);
  promise.innerJoin = vi.fn(() => makeChain(resolved));
  promise.where = vi.fn(() => makeChain(resolved));
  promise.from = vi.fn(() => makeChain(resolved));
  return promise;
};

vi.mock("@workspace/db", () => {
  const cols = (names: string[]) =>
    Object.fromEntries(names.map(n => [n, `${n}_col`]));

  const usersTable = cols(["clerkId", "id", "email", "firstName", "lastName", "role", "status", "isActive"]);
  const catalogItemsTable = cols([
    "id", "name", "alavontName", "luciferCruzName", "category", "alavontCategory",
    "price", "regularPrice", "stockQuantity", "stockUnit", "parLevel", "isAvailable",
  ]);
  const adminSettingsTable = cols(["tenantId", "pettyCash"]);
  const inventoryTemplatesTable = cols([
    "id", "tenantId", "itemName", "sectionName", "rowType", "unitType",
    "startingQuantityDefault", "displayOrder", "isActive", "catalogItemId",
    "deductionQuantityPerSale", "currentStock", "menuPrice", "payoutPrice", "parLevel",
  ]);
  const labTechShiftsTable = cols(["id", "techId", "status", "tenantId", "assignedShiftId"]);
  const shiftInventoryItemsTable = cols(["shiftId", "displayOrder"]);
  const ordersTable = cols(["assignedShiftId", "id", "customerId"]);
  const orderItemsTable = cols(["orderId"]);
  const auditLogsTable = {};
  const csrBoxesTable = cols(["id", "tenantId", "slug", "label", "isActive", "displayOrder", "description", "location"]);
  const inventoryLocationsTable = cols(["id", "tenantId", "name", "type", "csrBoxId", "isActive", "displayOrder", "createdAt", "updatedAt", "inventoryKind", "quarantineStatus", "quarantineReason"]);
  const inventoryBalancesTable = cols(["id", "tenantId", "productId", "locationId", "quantityOnHand", "parLevel", "updatedAt", "inventoryKind", "quarantineStatus", "quarantineReason"]);

  const db = {
    execute: vi.fn(() => Promise.resolve()),
    select: vi.fn(),
    selectDistinctOn: vi.fn(),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ returning: () => Promise.resolve([]) })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: () => Promise.resolve([]) })),
      })),
    })),
    delete: vi.fn(),
  };

  return {
    db,
    usersTable,
    catalogItemsTable,
    adminSettingsTable,
    inventoryTemplatesTable,
    labTechShiftsTable,
    shiftInventoryItemsTable,
    ordersTable,
    orderItemsTable,
    auditLogsTable,
    csrBoxesTable,
    inventoryLocationsTable,
    inventoryBalancesTable,
    nonCatalogInventoryItemsTable: cols(["id", "name", "parLevel", "tenantId", "isActive"]),
    nonCatalogInventoryBalancesTable: cols(["itemId", "locationId", "quantityOnHand", "tenantId"]),
  };
});

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col, val) => ({ col, val })),
  and: vi.fn((...args) => args),
  asc: vi.fn(c => c),
  desc: vi.fn(c => c),
  sql: vi.fn(),
}));

vi.mock("../../lib/singleTenant", () => ({
  getHouseTenantId: vi.fn().mockResolvedValue(1),
}));


vi.mock("../../lib/inventoryBalances", () => ({
  ensureStandardLocations: vi.fn().mockResolvedValue(undefined),
  ensureAllInventoryBalances: vi.fn().mockResolvedValue({ created: 0 }),
  recomputeCatalogInventoryTotals: vi.fn().mockResolvedValue(undefined),
  getOrphanInventoryBalanceReport: vi.fn().mockResolvedValue([
    { id: 77, productId: 999, locationId: 1, quantityOnHand: 4, parLevel: 0, inventoryKind: "sellable_catalog", quarantineStatus: "active", quarantineReason: null, productName: null, locationName: "Backstock", reason: "missing_catalog_product" },
  ]),
  getCatalogInventorySnapshot: vi.fn().mockResolvedValue({
    items: [{
      id: 1, name: "Item A", stockUnit: "#", parLevel: 3, totalStock: 8,
      stockQuantity: 8, locations: [
        { locationId: 1, name: "Backstock", type: "backstock", qty: 5, par: 2 },
        { locationId: 2, name: "Storefront", type: "storefront", qty: 3, par: 1 },
      ],
    }],
    locations: [
      { id: 1, name: "Backstock", type: "backstock", csrBoxId: null, displayOrder: 1 },
      { id: 2, name: "Storefront", type: "storefront", csrBoxId: 8, displayOrder: 2 },
    ],
  }),
}));
vi.mock("../../lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: vi.fn(() => ({ info: vi.fn(), error: vi.fn() })) },
}));

import { db } from "@workspace/db";
import inventoryRouter from "../inventory";
import shiftsRouter from "../shifts";

function makeAdmin() {
  return {
id: 1,
clerkId: "admin-clerk-id",
approvedByClerkId: "test-owner",
approvedAt: new Date(),
email: "admin@example.com",
firstName: "A",
lastName: "D",
role: "admin",
tenantId: 1,
status: "approved",
isActive: true,
  };
}

/**
 * Wires db.select so call #1 (loadDbUser → getOrCreateDbUser) returns the
 * admin user, and subsequent calls follow the supplied queue. Each entry can
 * be a fixed result array, or `"throw"` to simulate a DB failure on that
 * specific call.
 */
function configureDb(queue: Array<unknown[] | "throw">) {
  let n = 0;
  (db.select as ReturnType<typeof vi.fn>).mockImplementation(() => {
    n++;
    if (n === 1) return makeChain([makeAdmin()]);
    const next = queue[n - 2];
    if (next === "throw") throw new Error("simulated db failure");
    return makeChain(next ?? []);
  });
}

// JSON error handler matching the production one in app.ts. Mounting it here
// lets us verify that thrown errors come back as JSON, not HTML.
const jsonErrorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (res.headersSent) return;
  const status = (err as { status?: number }).status ?? 500;
  const message = err instanceof Error ? err.message : String(err);
  res.status(status).json({ error: message });
};

function buildApp(router: Router) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as Record<string, unknown>).log = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
    };
    next();
  });
  app.use("/api", router);
  app.use(jsonErrorHandler);
  return app;
}

beforeEach(() => {
    process.env.MYORDER_OWNER_CLERK_ID = "test-owner";
  vi.clearAllMocks();
  mockUserId = "admin-clerk-id";
});

describe("GET /api/admin/inventory/location-report", () => {
  const url = "/api/admin/inventory/location-report";
  beforeEach(() => {
    configureDb([
      [{ id: 7, name: "Tape", par: "4" }],
      [{ itemId: 7, locationId: 2, quantity: "0" }],
    ]);
    vi.mocked(db.selectDistinctOn).mockImplementation(() => makeChain([{ boxId: 8, firstName: "Jamie", lastName: "Lee" }]) as never);
  });

  it("selects one location with its on-hand, PAR, supplies, and latest CSR projection", async () => {
    const response = await supertest(buildApp(inventoryRouter)).get(`${url}?locationId=2`).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.locations).toEqual([{
      name: "Storefront",
      lastCsr: "Jamie Lee",
      inventory: [{ number: 1, name: "Item A", quantity: 3, par: 1 }],
      operational: [{ number: 7, name: "Tape", quantity: "0", par: "4" }],
    }]);
    expect(Number.isNaN(Date.parse(response.body.generatedAt))).toBe(false);
  });

  it("returns all scoped locations when no location is selected", async () => {
    const response = await supertest(buildApp(inventoryRouter)).get(url).expect(200);
    expect(response.body.locations.map((location: { name: string }) => location.name)).toEqual(["Backstock", "Storefront"]);
    expect(response.body.locations[0].lastCsr).toBeNull();
  });

  it("rejects an unknown location", async () => {
    await supertest(buildApp(inventoryRouter)).get(`${url}?locationId=999`).expect(404);
  });

  it("rejects a client-supplied tenant override", async () => {
    await supertest(buildApp(inventoryRouter)).get(`${url}?tenantId=2`).expect(403);
  });

  it("requires authentication", async () => {
    mockUserId = null;
    await supertest(buildApp(inventoryRouter)).get(url).expect(401);
  });
});

describe("GET /api/admin/inventory — JSON contract", () => {
  it("returns application/json with { items, locations, pettyCash } on success", async () => {
    // The route now calls ensureStandardLocations before the main queries.
    // Queue order (after loadDbUser at n=1):
    //   n=2  ensureStandardBoxes → one existing box (skip insertion)
    //   n=3  csrBoxes list for ensureStandardLocations
    //   n=4–7 four location-exists checks (return existing to skip insert)
    //   n=8  products (catalogItemsTable)
    //   n=9  locations (inventoryLocationsTable)
    //   n=10 balances (inventoryBalancesTable)
    //   n=11 admin settings
    configureDb([
      /* n=2 */ [{ id: 1, slug: "sales-box-1" }],
      /* n=3 */ [{ id: 1, slug: "sales-box-1" }, { id: 2, slug: "sales-box-2" }],
      /* n=4 */ [{ id: 1 }],
      /* n=5 */ [{ id: 2 }],
      /* n=6 */ [{ id: 3 }],
      /* n=7 */ [{ id: 4 }],
      /* n=8 products */ [
        {
          id: 1, name: "Item A", alavontName: null, luciferCruzName: null,
          category: "Stimulants", alavontCategory: null,
          price: "10.00", regularPrice: "12.00",
          stockQuantity: "5", stockUnit: "#", parLevel: "2", isAvailable: true,
          isWooManaged: false, isLocalAlavont: true,
        },
      ],
      /* n=9 locations */ [
        { id: 1, name: "Backstock", type: "backstock", csrBoxId: null, isActive: true, displayOrder: 1 },
        { id: 2, name: "Storefront", type: "storefront", csrBoxId: null, isActive: true, displayOrder: 2 },
      ],
      /* n=10 balances */ [
        { id: 1, productId: 1, locationId: 1, quantityOnHand: "5", parLevel: "2" },
        { id: 2, productId: 1, locationId: 2, quantityOnHand: "3", parLevel: "1" },
      ],
      /* n=11 settings */ [{ pettyCash: "100.00" }],
    ]);

    const res = await supertest(buildApp(inventoryRouter)).get("/api/admin/inventory");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(Array.isArray(res.body.locations)).toBe(true);
    // Item has per-location breakdown + totalStock (sum of all location qtys)
    expect(res.body.items[0]).toMatchObject({
      id: 1,
      name: "Item A",
      stockUnit: "#",
      parLevel: 3,
      totalStock: 8, // 5 (Backstock) + 3 (Storefront)
    });
    expect(typeof res.body.pettyCash).toBe("number");
  });


  it("returns orphan/quarantine report as JSON", async () => {
    configureDb([]);

    const res = await supertest(buildApp(inventoryRouter)).get("/api/admin/inventory/orphans");

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      id: 77,
      reason: "missing_catalog_product",
      productName: null,
    });
  });
  it("returns JSON 500 (never HTML) when the database throws", async () => {
    configureDb(["throw"]);

    const res = await supertest(buildApp(inventoryRouter)).get("/api/admin/inventory");

    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error).toMatch(/simulated db failure/);
    expect(res.text.startsWith("<")).toBe(false);
  });
});

describe("POST /api/admin/inventory-template/seed — JSON contract", () => {
  it("returns application/json with { inserted, updated } on success", async () => {
    // Existing-rows lookup → empty (everything will be inserted).
    configureDb([[]]);

    let insertedRows: Array<{ itemName: string }> = [];
    (db.insert as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      values: vi.fn((rows: Array<{ itemName: string }>) => {
        insertedRows = rows;
        return { returning: () => Promise.resolve([{ id: 1 }]) };
      }),
    }));
    (db.update as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve(undefined)),
      })),
    }));

    const res = await supertest(buildApp(shiftsRouter)).post("/api/admin/inventory-template/seed");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(typeof res.body.inserted).toBe("number");
    expect(typeof res.body.updated).toBe("number");
    expect(res.body.inserted).toBeGreaterThan(0);
    const insertedNames = insertedRows.map(row => row.itemName);
    expect(insertedNames).toContain("Butane Lighter");
    expect(insertedNames).not.toContain("Squirting Dildo");
    expect(insertedNames).not.toContain("Crimson Brick Condoms");
    expect(insertedNames).not.toContain("Soft Touch Satin Set");
  });

  it("returns JSON 500 (never HTML) when the database throws", async () => {
    configureDb(["throw"]);

    const res = await supertest(buildApp(shiftsRouter)).post("/api/admin/inventory-template/seed");

    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error).toMatch(/simulated db failure/);
    expect(res.text.startsWith("<")).toBe(false);
  });
});

describe("Frontend fetch shape — what admin/inventory.tsx expects", () => {
  it("GET /api/admin/inventory body has { items: InvItem[], locations: [], pettyCash: number }", async () => {
    // Minimal queue: ensureStandardLocations + 4 parallel data queries
    configureDb([
      /* n=2 ensureStandardBoxes   */ [{ id: 1 }],
      /* n=3 boxes list            */ [{ id: 1, slug: "sales-box-1" }, { id: 2, slug: "sales-box-2" }],
      /* n=4-7 loc-exists checks   */ [{ id: 1 }], [{ id: 2 }], [{ id: 3 }], [{ id: 4 }],
      /* n=8  products             */ [],
      /* n=9  locations            */ [],
      /* n=10 balances             */ [],
      /* n=11 settings             */ [{ pettyCash: "0" }],
    ]);
    const res = await supertest(buildApp(inventoryRouter)).get("/api/admin/inventory");
    expect(res.body).toHaveProperty("items");
    expect(res.body).toHaveProperty("locations");
    expect(res.body).toHaveProperty("pettyCash");
  });

  it("POST /api/admin/inventory-template/seed body has { inserted, updated }", async () => {
    configureDb([[]]);
    (db.insert as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      values: vi.fn(() => ({ returning: () => Promise.resolve([{ id: 1 }]) })),
    }));
    const res = await supertest(buildApp(shiftsRouter)).post("/api/admin/inventory-template/seed");
    expect(res.body).toHaveProperty("inserted");
    expect(res.body).toHaveProperty("updated");
  });
});
