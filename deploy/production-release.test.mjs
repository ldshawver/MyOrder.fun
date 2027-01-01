import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createCipheriv, createECDH, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import {
  APPROVED_RELEASE,
  EXPECTED_PRODUCTION_MIGRATIONS,
  APPLIED_PRODUCTION_MIGRATIONS,
  FROZEN_RELEASE,
  MIGRATION_0077,
  MIGRATION_0078,
  MIGRATION_0079,
  MIGRATION_0080,
  MIGRATION_0081,
  MIGRATION_0082,
  MIGRATION_0083,
  PRESERVED_SNAPSHOT,
  PRODUCTION_BASELINE,
  PRODUCTION,
  PRODUCTION_SMOKE_DOCKER_CHECKS,
  PRODUCTION_STEPS,
  PRE_RELEASE_SCHEMA_INVARIANTS,
  assertApprovedImageMetadata,
  assertReleaseArchiveEntries,
  assertSafePrintAssetArchive,
  assertPreReleaseSchemaInvariantDiagnostics,
  migrationsForRestoredLedger,
  campaignMigrationSchemaSql,
  integratedMigrationSchemaSql,
  customerAlertSchemaSql,customerAlertMigrationPlan,classifyCustomerAlertLineage,assertCustomerAlertRuntimeBoundary,customerAlertRollbackDisposition,
  integratedMigrationPlan,
  integratedRollbackDisposition,
  assertNoMigrationPrivateAdminRelease,noMigrationPrivateRollbackDisposition,assertActivePrivateRuntimeContinuity,
  assertZappyAiExplicitlyDisabled,
  APPROVED_ZAPPY_AI_MODE,
  ZAPPY_PRIVATE_BASE, ZAPPY_PRIVATE_MODEL, ZAPPY_CA_HOST, ZAPPY_CA_CONTAINER,
  assertZappyPrivateEnvironment, assertZappyPrivateComposeConfig, verifyZappyPrivateGateway, verifyZappyPrivateRuntime, requestZappyModels,ZAPPY_CA_FINGERPRINT,
  APPROVED_REVIEWED_CHECKOUT_WRITER,
  releaseRepresentativeCountsSql,
  assertLegacySmsRollbackBoundary,
  assertPaymentReleaseNotificationContinuity,
  assertNoPaymentReleaseMigration,
  loadDigitalCheckoutDowngradeGuard,
  verifyDigitalCheckoutDowngradeBeforeRestart,
  DIGITAL_CHECKOUT_DOWNGRADE_GUARD_SHA256,
  assertCsrNotificationConfig,
  verifyCsrSmsProviderReadiness,
  assertProductionConfig,
  assertRelease,
  assertReleaseIdentityManifest,
  assertReusableReleaseIdentity,
  classifyMigrationLineage,
  assertKnownNonWriterService,
  assertProductionPayPalReadiness,
  verifyFreshProductionPayPalReadiness,
  decryptProductionPayPalSettings,
  assertPublicCatalogSmokePayload,
  assertPlatformSmokeDocument,
  executeProductionSequence,
  inspectAndExtractPrintAssetArchive,
  loadPreservedSnapshot,
  mayRestoreRollbackApi,
  waitForIsolatedRecoveryPostgres,
  preReleaseSchemaDiagnosticSql,
  preservePrintAssetTree,
  hasExactPersistentPrintAssetMount,
  requestLoopbackJsonWithHost,
  readSmokeComposeServiceInventory,
  readSmokeRecentServiceLogs,
  runSmokeDockerCheck,
  sameWriterInventory,
  selectPreservedSnapshotMetadata,
} from "./production-release.mjs";

function captureSuccessfulDockerSpawn() {
  const calls = [];
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0, signal: null, stdout: "[]", stderr: "" };
    },
  };
}

function assertPinnedSmokeComposeEnvironment(options) {
  assert.equal(options.encoding, "utf8");
  assert.equal(options.env.DEPLOY_SHA, APPROVED_RELEASE.sha);
  assert.equal(
    options.env.MYORDER_API_IMAGE,
    `ghcr.io/ldshawver/myorder-api@${APPROVED_RELEASE.manifests.api}`,
  );
  assert.equal(
    options.env.MYORDER_PLATFORM_IMAGE,
    `ghcr.io/ldshawver/myorder-platform@${APPROVED_RELEASE.manifests.platform}`,
  );
  assert.equal(
    options.env.MYORDER_MIGRATE_IMAGE,
    `ghcr.io/ldshawver/myorder-migrate@${APPROVED_RELEASE.manifests.migrate}`,
  );
  assert.equal(options.env.WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED, "true");
}

test("production smoke Compose service inventory uses the pinned release environment", () => {
  const compose = { args: ["compose", "--project-name", PRODUCTION.project] };
  const capture = captureSuccessfulDockerSpawn();
  readSmokeComposeServiceInventory(compose, capture.spawn);
  assert.equal(capture.calls.length, 1);
  assert.equal(capture.calls[0].command, "docker");
  assert.deepEqual(capture.calls[0].args, [
    ...compose.args,
    "ps",
    "--format",
    "json",
  ]);
  assertPinnedSmokeComposeEnvironment(capture.calls[0].options);
});

test("production smoke Compose log review uses the pinned release environment", () => {
  const compose = { args: ["compose", "--project-name", PRODUCTION.project] };
  const capture = captureSuccessfulDockerSpawn();
  readSmokeRecentServiceLogs(compose, capture.spawn);
  assert.equal(capture.calls.length, 1);
  assert.equal(capture.calls[0].command, "docker");
  assert.deepEqual(capture.calls[0].args, [
    ...compose.args,
    "logs",
    "--no-color",
    "--since",
    "10m",
    "--tail",
    "500",
    "api",
    "platform",
    "nginx",
  ]);
  assertPinnedSmokeComposeEnvironment(capture.calls[0].options);
});

for (const [checkName, label] of Object.entries(
  PRODUCTION_SMOKE_DOCKER_CHECKS,
)) {
  test(`production smoke Docker failure identifies ${checkName} without exposing process data`, () => {
    const sensitive = "client_secret=do-not-print customer@example.test";
    const failingSpawn = () => ({
      status: 17,
      signal: null,
      error: undefined,
      stdout: sensitive,
      stderr: sensitive,
    });
    assert.throws(
      () =>
        runSmokeDockerCheck(
          label,
          ["sensitive-command-argument"],
          {},
          failingSpawn,
        ),
      (error) => {
        assert.match(
          error.message,
          new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        );
        assert.match(
          error.message,
          /exit=17 signal=none error_code=none context=stderr-redacted/,
        );
        assert.doesNotMatch(
          error.message,
          /do-not-print|customer@example|sensitive-command-argument/,
        );
        return true;
      },
    );
  });
}

test("production smoke Docker failure context uses safe categories instead of raw stderr", () => {
  const label = PRODUCTION_SMOKE_DOCKER_CHECKS.containerMetadataInspection;
  assert.throws(
    () =>
      runSmokeDockerCheck(label, ["inspect", "sensitive-id"], {}, () => ({
        status: 1,
        signal: "SIGTERM",
        error: { code: "ENOENT", message: "do-not-print" },
        stdout: "",
        stderr: "Error response from daemon: No such container: sensitive-id",
      })),
    (error) => {
      assert.match(error.message, /signal=SIGTERM error_code=ENOENT context=container-not-found/);
      assert.doesNotMatch(error.message, /sensitive-id|do-not-print|Error response/);
      return true;
    },
  );
});

test("every final-smoke Docker subprocess uses a specific safe diagnostic label", () => {
  const controller = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  const start = controller.indexOf("    smoke: async () => {");
  const end = controller.indexOf("\n    },\n  };", start);
  assert.ok(start >= 0 && end > start);
  const smoke = controller.slice(start, end);
  for (const checkName of [
    "activeTenantProjection",
    "catalogueEligibilityProjection",
    "projectContainerInventory",
    "containerMetadataInspection",
  ])
    assert.match(
      smoke,
      new RegExp(`PRODUCTION_SMOKE_DOCKER_CHECKS\\.${checkName}`),
    );
  assert.match(smoke, /readSmokeComposeServiceInventory\(compose\)/);
  assert.match(smoke, /readSmokeRecentServiceLogs\(compose\)/);
  assert.doesNotMatch(smoke, /\brun\("docker"/);
});

const releaseRoot = path.join(PRODUCTION.root, "releases", APPROVED_RELEASE.sha);
const archivePath = path.join(
  PRODUCTION.root,
  "incoming",
  `${APPROVED_RELEASE.sha}.tar.gz`,
);
const preservedSnapshotCandidate = () => ({
  metadataPath: `/safe/${PRESERVED_SNAPSHOT.archiveName}.metadata.json`,
  metadata: {
    sourceApiRevision: PRESERVED_SNAPSHOT.sourceApiRevision,
    sourceApiImage: PRESERVED_SNAPSHOT.sourceApiImage,
    sourcePlatformRevision: PRESERVED_SNAPSHOT.sourcePlatformRevision,
    sourcePlatformImage: PRESERVED_SNAPSHOT.sourcePlatformImage,
    targetSha: PRESERVED_SNAPSHOT.targetSha,
    targetTree: PRESERVED_SNAPSHOT.targetTree,
    productionProject: PRODUCTION.project,
    database: PRODUCTION.database,
    ledgerRows: 51,
    ledger: Array.from({ length: 51 }, (_, index) => `${index + 1}|hash|${index + 1}`).join("\n"),
    representativeCounts: "orders=1;inventory_transaction_log=2;inventory_reservations=3;inventory_balances=4;catalog_items=5;order_items=6",
    archiveSha256: PRESERVED_SNAPSHOT.archiveSha256,
  },
});
const productionClerkPublishableKey = `pk_live_${Buffer.from("clerk.myorder.fun$").toString("base64url")}`;
const expectedConfig = {
  name: "deploy",
  services: {
    api: {
      image: APPROVED_RELEASE.references.api,
      environment: {
        NODE_ENV: "production",
        DATABASE_URL: "postgres://app@db:5432/alavont",
        CLERK_SECRET_KEY: "sk_live_masked",
        CLERK_PUBLISHABLE_KEY: productionClerkPublishableKey,
        CLERK_PROXY_URL: "https://myorder.fun/api/__clerk",
        SESSION_SECRET: "masked",
        SETTINGS_ENC_KEY: "masked",
        MYORDER_OWNER_CLERK_ID: "user_testowner",
        WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED: "true",
        RECEIPT_PRINT_ENABLED: "false",
        LABEL_PRINT_ENABLED: "false",
        ORDER_NOTIFICATION_WORKER_ENABLED: "0",
        PUSH_ENABLED: "false",
        SMS_ENABLED: "false",
        PAYMENT_MODE: "disabled",
        PAYPAL_ENVIRONMENT: "",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        PAYPAL_WEBHOOK_ID: "",
      },
      volumes: [
        {
          source: "/opt/alavont/shared/print-assets",
          target: "/var/lib/myorder/print-assets",
        },
      ],
    },
    platform: { image: APPROVED_RELEASE.references.platform, build: { args: {
      VITE_CLERK_PUBLISHABLE_KEY: productionClerkPublishableKey,
      VITE_CLERK_PROXY_URL: "https://myorder.fun/api/__clerk",
    } } },
    db: {
      environment: {
        POSTGRES_DB: "alavont",
        POSTGRES_USER: "alavont_user",
        POSTGRES_PASSWORD: "masked",
      },
    },
    migrate: {
      image: APPROVED_RELEASE.references.migrate,
      environment: { DATABASE_URL: "postgres://app@db:5432/alavont" },
    },
    nginx: {
      ports: ["127.0.0.1:8081:80"],
      volumes: [{
        source: "/opt/alavont/deploy/nginx/nginx.conf",
        target: "/etc/nginx/nginx.conf",
      }],
    },
  },
  volumes: { postgres_data: { name: "deploy_postgres_data" } },
  networks: {
    internal: { name: "deploy_internal" },
    external: { name: "deploy_external" },
  },
};

test("public catalogue smoke gate validates the API items response contract", () => {
  assert.equal(
    assertPublicCatalogSmokePayload({ items: [{ id: 1 }], total: 304 }, 304),
    1,
  );
  assert.throws(
    () => assertPublicCatalogSmokePayload({ items: [{ id: 1 }], total: 304 }, 303),
    /eligibility projection/,
  );
  assert.throws(
    () => assertPublicCatalogSmokePayload({ products: [{ id: 1 }], total: 1 }),
    /returned no items/,
  );
  assert.throws(
    () => assertPublicCatalogSmokePayload({ items: [], total: 0 }),
    /returned no items/,
  );
});

test("sign-in and POS shell smoke gates require the production HTML application", () => {
  const response = { ok: true, status: 200, headers: { get: () => "text/html; charset=utf-8" } };
  assert.equal(assertPlatformSmokeDocument(response, '<main id="root"></main>', "sign-in"), 200);
  assert.throws(() => assertPlatformSmokeDocument({ ...response, ok: false }, '<main id="root"></main>', "POS shell"), /POS shell/);
  assert.throws(() => assertPlatformSmokeDocument(response, "not the app", "sign-in"), /sign-in/);
});

test("accepts only the approved frozen release identity and immutable release path", () => {
  assert.equal(
    assertRelease({
      sha: APPROVED_RELEASE.sha,
      tree: APPROVED_RELEASE.tree,
      releaseRoot,
      archivePath,
      archiveSha256: "a".repeat(64),
    }),
    true,
  );
  assert.throws(() => assertReleaseIdentityManifest(
    { baseSha: FROZEN_RELEASE.sha, baseTree: FROZEN_RELEASE.tree, sha: "b".repeat(40), tree: APPROVED_RELEASE.tree },
    { sha: APPROVED_RELEASE.sha, tree: APPROVED_RELEASE.tree },
  ), /protected candidate identity/);
  assert.equal(assertReleaseIdentityManifest(
    { baseSha: FROZEN_RELEASE.sha, baseTree: FROZEN_RELEASE.tree, sha: APPROVED_RELEASE.sha, tree: APPROVED_RELEASE.tree },
    { sha: APPROVED_RELEASE.sha, tree: APPROVED_RELEASE.tree },
  ), true);
  assert.throws(
    () =>
      assertRelease({
        sha: APPROVED_RELEASE.sha,
        tree: APPROVED_RELEASE.tree,
        releaseRoot: PRODUCTION.root,
        archivePath,
        archiveSha256: "a".repeat(64),
      }),
    /directory/,
  );
  assert.throws(
    () =>
      assertRelease({
        sha: APPROVED_RELEASE.sha,
        tree: APPROVED_RELEASE.tree,
        releaseRoot,
        archivePath: "/opt/alavont/deploy/.env",
        archiveSha256: "a".repeat(64),
      }),
    /incoming/,
  );
  assert.throws(
    () =>
      assertRelease({
        sha: FROZEN_RELEASE.sha,
        tree: APPROVED_RELEASE.tree,
        releaseRoot,
        archivePath,
        archiveSha256: "a".repeat(64),
      }),
    /approved immutable candidate/,
  );
});

test("release archives cannot materialize production operational artifacts", () => {
  assert.equal(assertReleaseArchiveEntries([
    "artifacts/api-server/dist/index.mjs",
    "deploy/docker-compose.yml",
    "MYORDER-RELEASE-IDENTITY.json",
  ]), true);
  for (const entry of [
    "incoming/customer-upload.tar.gz",
    "media/receipt-logo.png",
    "shared/print-assets/logo.png",
    "control/tooling/production-release.mjs",
    "releases/previous/MYORDER-RELEASE-IDENTITY.json",
    "quarantine/item",
    "deploy/.env",
    "deploy/backups/dump.sql",
    "ssh-keyscan.err",
    "udo apt-get update",
    "../deploy/.env",
  ])
    assert.throws(() => assertReleaseArchiveEntries([entry]), /operational artifact|unsafe path/);
});

test("production preflight is separately authorized and cannot reach mutation steps", () => {
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const start = controller.indexOf('if (command === "preflight")');
  const end = controller.indexOf("  try {", start);
  const preflight = controller.slice(start, end);
  assert.ok(start > 0 && end > start);
  for (const step of ["validate", "verify-release-images", "validate-lineage", "verify-writer-inventory"])
    assert.ok(preflight.includes(step));
  assert.doesNotMatch(preflight, /stop-writers|snapshot|restore-rehearsal|migrate|start-api|start-platform-proxy/);
  assert.match(workflow, /I_AUTHORIZE_PRODUCTION_PREFLIGHT/);
  assert.match(workflow, /inputs\.release_action == 'preflight'/);
  assert.match(workflow, /inputs\.release_action == 'deploy'/);
  assert.match(workflow, /if: \$\{\{ inputs\.release_action == 'deploy' \}\}/);
});

test("production public catalogue smoke sends the exact MyOrder host over loopback", async () => {
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  const observed = {};
  const requestImpl = (target, options, callback) => {
    observed.url = target.href;
    observed.host = options.headers.host;
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = (error) => request.emit("error", error);
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = () => response;
      callback(response);
      response.emit("data", JSON.stringify({ items: [{ id: 1 }], total: 1 }));
      response.emit("end");
    });
    return request;
  };
  const result = await requestLoopbackJsonWithHost(
    "http://127.0.0.1:8081/api/public/catalog",
    "myorder.fun",
    10_000,
    requestImpl,
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { items: [{ id: 1 }], total: 1 });
  assert.deepEqual(observed, {
    url: "http://127.0.0.1:8081/api/public/catalog",
    host: "myorder.fun",
  });
  assert.match(controller, /requestLoopbackJsonWithHost\(\s*"http:\/\/127\.0\.0\.1:8081\/api\/public\/catalog",\s*"myorder\.fun"/);
  assert.doesNotMatch(controller, /headers: \{ host: "shop\.lucifercruz\.com" \}/);
  assert.match(controller, /Production MyOrder public catalogue smoke test failed/);
});

test("production loopback smoke request rejects non-loopback targets and invalid hosts", () => {
  assert.throws(
    () => requestLoopbackJsonWithHost("https://myorder.fun/api/public/catalog", "myorder.fun"),
    /IPv4 loopback/,
  );
  assert.throws(
    () => requestLoopbackJsonWithHost("http://127.0.0.1:8081/api/public/catalog", "myorder.fun:8081"),
    /host must be myorder\.fun/,
  );
});

test("production nginx keeps the Clerk browser proxy outside the general API rate limit", () => {
  const nginx = readFileSync(new URL("./nginx/nginx.conf", import.meta.url), "utf8");
  const clerk = nginx.match(/location \^~ \/api\/__clerk\/ \{([\s\S]*?)\n        \}/)?.[1] ?? "";
  const api = nginx.match(/location \/api\/ \{([\s\S]*?)\n        \}/)?.[1] ?? "";
  assert.match(clerk, /proxy_pass \$api_host/);
  assert.doesNotMatch(clerk, /limit_req/);
  assert.match(api, /limit_req zone=api burst=60 nodelay/);
});

test("isolated restore schema diagnostics name only safe expected and actual facts", () => {
  const passing = PRE_RELEASE_SCHEMA_INVARIANTS.map(({ id, expected }) => ({ id, actual: expected }));
  assert.equal(assertPreReleaseSchemaInvariantDiagnostics(passing), true);

  const missingIndex = structuredClone(passing);
  missingIndex.find(({ id }) => id === "public.orders_tenant_id_id_unique").actual = "missing";
  assert.throws(
    () => assertPreReleaseSchemaInvariantDiagnostics(missingIndex),
    /public\.orders_tenant_id_id_unique expected=matching unique index actual=missing/,
  );

  const partiallyApplied0082 = structuredClone(passing);
  partiallyApplied0082.find(({ id }) => id === "public.orders.pickup_at").actual = "present";
  assert.throws(
    () => assertPreReleaseSchemaInvariantDiagnostics(partiallyApplied0082),
    /public\.orders\.pickup_at expected=missing actual=present/,
  );

  const unsafe = structuredClone(passing);
  unsafe[0].actual = "customer@example.test";
  assert.throws(
    () => assertPreReleaseSchemaInvariantDiagnostics(unsafe),
    (error) => /unsafe or unknown value/.test(error.message) && !error.message.includes("customer@example.test"),
  );
  assert.throws(
    () => assertPreReleaseSchemaInvariantDiagnostics(passing.slice(1)),
    /result set is incomplete/,
  );
});

test("print asset archive rejects traversal, links, special entries, and duplicates without disclosing paths", () => {
  assert.equal(
    assertSafePrintAssetArchive(
      ["./", "./7/", `./7/${"a".repeat(64)}.png`],
      ["d", "d", "-"],
    ),
    true,
  );
  for (const [entries, types, check] of [
    [["./", "../tenant-secret.png"], ["d", "-"], "archive-entry-path"],
    [["./", "/absolute/tenant-secret.png"], ["d", "-"], "archive-entry-path"],
    [["./", "./tenant-secret"], ["d", "l"], "archive-entry-type"],
    [["./", "./tenant-secret"], ["d", "h"], "archive-entry-type"],
    [["./", "./tenant-secret", "./tenant-secret"], ["d", "d", "d"], "archive-entry-duplicate"],
  ]) {
    assert.throws(
      () => assertSafePrintAssetArchive(entries, types),
      (error) => error.message === `Print asset preservation check failed: ${check}` &&
        !error.message.includes("tenant-secret"),
    );
  }
});

test("print asset archive normalizes root-owned mode-0700 directories only inside its private extraction", () => {
  const root = mkdtempSync(path.join(tmpdir(), "myorder-print-archive-"));
  try {
    const source = path.join(root, "source");
    const extracted = path.join(root, "extracted");
    const destination = path.join(root, "destination");
    mkdirSync(path.join(source, "7"), { recursive: true });
    mkdirSync(extracted);
    mkdirSync(destination);
    const untouchedLegacyDirectory = path.join(destination, "profile-images");
    mkdirSync(untouchedLegacyDirectory, { mode: 0o700 });
    chmodSync(untouchedLegacyDirectory, 0o000);
    const bytes = Buffer.from("root-owned-fixture");
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(source, "7", `${digest}.png`), bytes);
    const archive = path.join(root, "assets.tar");
    const created = spawnSync(
      "tar",
      ["--create", "--file", archive, "--owner=0", "--group=0", "--mode=u=rwx,go=", "--directory", source, "."],
      { encoding: "utf8" },
    );
    assert.equal(created.status, 0, created.stderr);
    inspectAndExtractPrintAssetArchive(archive, extracted);
    assert.equal(statSync(path.join(extracted, "7")).uid, process.getuid());
    assert.equal(statSync(path.join(extracted, "7")).mode & 0o777, 0o700);
    assert.deepEqual(preservePrintAssetTree(extracted, destination), { fileCount: 1 });
    assert.deepEqual(readFileSync(path.join(destination, "7", `${digest}.png`)), bytes);
    assert.equal(statSync(untouchedLegacyDirectory).mode & 0o777, 0o000);
    chmodSync(untouchedLegacyDirectory, 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("print asset extraction integration rejects traversal and symlink archives before writing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "myorder-print-unsafe-archive-"));
  try {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    mkdirSync(source);
    mkdirSync(destination);
    writeFileSync(path.join(source, "safe"), "not-an-asset");
    const traversalArchive = path.join(root, "traversal.tar");
    const traversalCreated = spawnSync(
      "tar",
      ["--create", "--file", traversalArchive, "--transform=s#safe#../private-secret#", "--directory", source, "safe"],
      { encoding: "utf8" },
    );
    assert.equal(traversalCreated.status, 0, traversalCreated.stderr);
    assert.throws(
      () => inspectAndExtractPrintAssetArchive(traversalArchive, destination),
      (error) => error.message === "Print asset preservation check failed: archive-entry-path" &&
        !error.message.includes("private-secret"),
    );
    symlinkSync("safe", path.join(source, "unsafe-link"));
    const symlinkArchive = path.join(root, "symlink.tar");
    const symlinkCreated = spawnSync(
      "tar",
      ["--create", "--file", symlinkArchive, "--directory", source, "unsafe-link"],
      { encoding: "utf8" },
    );
    assert.equal(symlinkCreated.status, 0, symlinkCreated.stderr);
    assert.throws(
      () => inspectAndExtractPrintAssetArchive(symlinkArchive, destination),
      /Print asset preservation check failed: archive-entry-type/,
    );
    assert.deepEqual(readdirSync(destination), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("print asset preservation fails closed on inaccessible trees and symlinks with safe diagnostics", () => {
  const root = mkdtempSync(path.join(tmpdir(), "myorder-print-safety-"));
  try {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    mkdirSync(source);
    mkdirSync(destination);
    const inaccessible = path.join(source, "private-secret-directory");
    mkdirSync(inaccessible, { mode: 0o700 });
    chmodSync(inaccessible, 0o000);
    assert.throws(
      () => preservePrintAssetTree(source, destination),
      (error) => error.message === "Print asset preservation check failed: source-tree-readable" &&
        !error.message.includes("private-secret-directory"),
    );
    chmodSync(inaccessible, 0o700);
    rmSync(inaccessible, { recursive: true });
    symlinkSync("../outside-secret", path.join(source, "unsafe-link"));
    assert.throws(
      () => preservePrintAssetTree(source, destination),
      (error) => error.message === "Print asset preservation check failed: source-entry-type" &&
        !error.message.includes("unsafe-link"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("print asset preservation enforces source hashes and immutable destination contents", () => {
  const root = mkdtempSync(path.join(tmpdir(), "myorder-print-integrity-"));
  try {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    mkdirSync(path.join(source, "12"), { recursive: true });
    mkdirSync(destination);
    const bytes = Buffer.from("verified-print-asset");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const sourceFile = path.join(source, "12", `${digest}.webp`);
    writeFileSync(sourceFile, bytes);
    assert.deepEqual(preservePrintAssetTree(source, destination), { fileCount: 1 });
    assert.deepEqual(preservePrintAssetTree(source, destination), { fileCount: 1 });
    writeFileSync(path.join(destination, "12", `${digest}.webp`), "different-bytes");
    assert.throws(
      () => preservePrintAssetTree(source, destination),
      /Print asset preservation check failed: destination-content-mismatch/,
    );
    rmSync(path.join(destination, "12", `${digest}.webp`));
    writeFileSync(sourceFile, "tampered-source");
    assert.throws(
      () => preservePrintAssetTree(source, destination),
      /Print asset preservation check failed: source-content-hash/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("profile-image preservation keeps UUID WebP uploads and validated temporary metadata", () => {
  const root = mkdtempSync(path.join(tmpdir(), "myorder-profile-assets-"));
  try {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    const id = "9baf49fb-bbc9-47a4-8a60-27ecf8c56592";
    mkdirSync(path.join(source, "profile-images", ".staging"), { recursive: true });
    mkdirSync(destination);
    const webp = Buffer.from("RIFF\x04\x00\x00\x00WEBP", "binary");
    const final = path.join("profile-images", `${id}.webp`);
    const temporary = path.join("profile-images", ".staging", `${id}.webp`);
    const metadata = path.join("profile-images", ".staging", `${id}.meta`);
    writeFileSync(path.join(source, final), webp);
    writeFileSync(path.join(source, temporary), webp);
    writeFileSync(path.join(source, metadata), JSON.stringify({ emailDigest: "a".repeat(64), expiresAt: 1795000000000 }));
    assert.deepEqual(preservePrintAssetTree(source, destination), { fileCount: 3 });
    assert.deepEqual(preservePrintAssetTree(source, destination), { fileCount: 3 });
    for (const file of [final, temporary, metadata])
      assert.deepEqual(readFileSync(path.join(destination, file)), readFileSync(path.join(source, file)));
    assert.equal(statSync(path.join(destination, metadata)).mode & 0o777, 0o600);
    writeFileSync(path.join(destination, final), "changed");
    assert.throws(() => preservePrintAssetTree(source, destination), /destination-content-mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("profile-image preservation rejects unknown paths, malformed content and unsafe metadata", () => {
  const id = "9baf49fb-bbc9-47a4-8a60-27ecf8c56592";
  for (const [relative, bytes, error] of [
    ["profile-images/not-a-uuid.webp", "RIFF", "source-file-path"],
    [`profile-images/${id}.meta`, "{}", "source-file-path"],
    [`profile-images/${id}.webp`, "not-webp", "source-profile-content"],
    [`profile-images/.staging/${id}.meta`, "not-json", "source-profile-metadata"],
    [`profile-images/.staging/${id}.meta`, JSON.stringify({ emailDigest: "email@example.test", expiresAt: 100 }), "source-profile-metadata"],
    [`profile-images/.staging/${id}.meta`, JSON.stringify({ emailDigest: "a".repeat(64), expiresAt: 100, extra: true }), "source-profile-metadata"],
  ]) {
    const root = mkdtempSync(path.join(tmpdir(), "myorder-profile-unsafe-"));
    try {
      const source = path.join(root, "source");
      const destination = path.join(root, "destination");
      mkdirSync(path.dirname(path.join(source, relative)), { recursive: true });
      mkdirSync(destination);
      writeFileSync(path.join(source, relative), bytes);
      assert.throws(() => preservePrintAssetTree(source, destination), new RegExp(error));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("persistent print-asset mount identity is exact, writable and unambiguous", () => {
  const destination = "/opt/alavont/shared/print-assets";
  const exact = {
    Mounts: [{
      Type: "bind",
      Source: destination,
      Destination: "/var/lib/myorder/print-assets",
      RW: true,
    }],
  };
  assert.equal(hasExactPersistentPrintAssetMount(exact, destination), true);
  assert.equal(hasExactPersistentPrintAssetMount({ Mounts: [] }, destination), false);
  assert.equal(hasExactPersistentPrintAssetMount({ Mounts: [{ ...exact.Mounts[0], RW: false }] }, destination), false);
  assert.equal(hasExactPersistentPrintAssetMount({ Mounts: [{ ...exact.Mounts[0], Source: "/tmp/print-assets" }] }, destination), false);
  assert.equal(hasExactPersistentPrintAssetMount({ Mounts: [{ ...exact.Mounts[0], Destination: "/tmp/print-assets" }] }, destination), false);
  assert.equal(hasExactPersistentPrintAssetMount({ Mounts: [exact.Mounts[0], exact.Mounts[0]] }, destination), false);
});

test("already-applied lineage does not disable recovery before a replacement or migration starts", async () => {
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  const lineage = controller.slice(controller.indexOf('"validate-lineage": async'), controller.indexOf('"verify-writer-inventory": async'));
  assert.doesNotMatch(lineage, /migrationStarted\s*=\s*true/);
  let apiStopAttempted = false;
  const actions = Object.fromEntries(PRODUCTION_STEPS.map(step => [step, async () => {
    if (step === "stop-writers") apiStopAttempted = true;
    if (step === "verify-writers-stopped") throw new Error("asset validation failed");
  }]));
  await assert.rejects(executeProductionSequence(actions), /asset validation failed/);
  assert.equal(mayRestoreRollbackApi({ apiStopAttempted, migrationStarted: false, replacementStarted: false }), true);
  assert.equal(mayRestoreRollbackApi({ apiStopAttempted, migrationStarted: false, replacementStarted: true }), false);
  assert.equal(mayRestoreRollbackApi({ apiStopAttempted, migrationStarted: true, replacementStarted: false }), false);
  assert.match(controller, /replacementStarted = true;\s*return run\("docker"/);
});

test("isolated restore accepts each exact 0077-0081 predecessor, including production's 56-row baseline", () => {
  for (const ledgerRows of [51, 52, 53, 54, 55, 56]) {
    const passing = PRE_RELEASE_SCHEMA_INVARIANTS.map(({ id, expected }) => ({
      id,
      actual: id === "migration_ledger_rows"
        ? String(ledgerRows)
        : id === "public.catalogue_inventory_reconciliation_events"
          ? ledgerRows === 51 ? "missing" : "table"
          : id === "public.inventory_history_baseline_repair_events"
            ? ledgerRows < 53 ? "missing" : "table"
            : expected,
    }));
    assert.equal(assertPreReleaseSchemaInvariantDiagnostics(passing, ledgerRows), true);
  }

  assert.deepEqual(migrationsForRestoredLedger(51).map(([migration]) => migration.tag), [
    "0077_catalogue_inventory_reconciliation",
    "0078_inventory_history_baseline_repair",
    "0079_verified_zero_opening_counts",
    "0080_csr_delivery_closeout_accounting",
    "0081_csr_inventory_accountability",
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(52).map(([migration]) => migration.tag), [
    "0078_inventory_history_baseline_repair",
    "0079_verified_zero_opening_counts",
    "0080_csr_delivery_closeout_accounting",
    "0081_csr_inventory_accountability",
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(53).map(([migration]) => migration.tag), [
    "0079_verified_zero_opening_counts",
    "0080_csr_delivery_closeout_accounting",
    "0081_csr_inventory_accountability",
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(54).map(([migration]) => migration.tag), [
    "0080_csr_delivery_closeout_accounting",
    "0081_csr_inventory_accountability",
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(55).map(([migration]) => migration.tag), [
    "0081_csr_inventory_accountability",
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(56).map(([migration]) => migration.tag), [
    "0082_location_pickup_scheduling",
    "0083_uber_quote_authoritative_settings",
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(migrationsForRestoredLedger(58).map(([migration]) => migration.tag), [
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.deepEqual(
    migrationsForRestoredLedger(62).map(([migration]) => migration.tag),
    ["0088_storefront_closures", "0089_holiday_decorations", "0090_staff_active_sessions", "0091_customer_amounts_owed", "0092_shift_inventory_override_codes"],
  );
  assert.deepEqual(migrationsForRestoredLedger(63).map(([migration]) => migration.tag), ["0089_holiday_decorations", "0090_staff_active_sessions", "0091_customer_amounts_owed", "0092_shift_inventory_override_codes"]);
  assert.deepEqual(migrationsForRestoredLedger(64).map(([migration]) => migration.tag), ["0090_staff_active_sessions", "0091_customer_amounts_owed", "0092_shift_inventory_override_codes"]);
  assert.deepEqual(migrationsForRestoredLedger(65).map(([migration]) => migration.tag), ["0091_customer_amounts_owed", "0092_shift_inventory_override_codes"]);
  assert.deepEqual(migrationsForRestoredLedger(66).map(([migration]) => migration.tag), ["0092_shift_inventory_override_codes"]);
  assert.deepEqual(migrationsForRestoredLedger(67), []);
  assert.deepEqual(migrationsForRestoredLedger(71).map(([migration]) => migration.tag), ["0097_zappy_support_chat"]);
  assert.deepEqual(migrationsForRestoredLedger(72).map(([migration]) => migration.tag), ["0098_csr_claim_alerts","0099_zappy_scheduled_campaigns"]);
  assert.deepEqual(migrationsForRestoredLedger(73).map(([migration]) => migration.tag), ["0099_zappy_scheduled_campaigns"]);
  assert.deepEqual(migrationsForRestoredLedger(74), []);
  for (const unsupported of [50, 57, 61, 68]) {
    assert.throws(() => migrationsForRestoredLedger(unsupported), /not a recognized release predecessor/);
  }
});

test("pre-release slug uniqueness requires the canonical valid and ready lower(slug) index", () => {
  const passing = PRE_RELEASE_SCHEMA_INVARIANTS.map(({ id, expected }) => ({ id, actual: expected }));
  assert.equal(assertPreReleaseSchemaInvariantDiagnostics(passing), true);
  assert.ok(passing.some(({ id }) => id === "public.tenants_slug_ci_unique_idx"));
  assert.ok(!passing.some(({ id }) => id === "public.tenants_slug_unique"));

  const obsoleteOnly = passing.map((fact) =>
    fact.id === "public.tenants_slug_ci_unique_idx"
      ? { id: "public.tenants_slug_unique", actual: "matching unique index" }
      : fact,
  );
  assert.throws(
    () => assertPreReleaseSchemaInvariantDiagnostics(obsoleteOnly),
    /unsafe or unknown value/,
  );

  const sql = preReleaseSchemaDiagnosticSql();
  assert.match(sql, /index_class\.relname='tenants_slug_ci_unique_idx'/);
  assert.match(sql, /i\.indisunique AND i\.indisvalid AND i\.indisready/);
  assert.match(sql, /i\.indnatts=1 AND i\.indnkeyatts=1/);
  assert.match(sql, /i\.indpred IS NULL/);
  assert.match(sql, /pg_get_indexdef\(i\.indexrelid, 1, true\)='lower\(slug\)'/);
  assert.doesNotMatch(sql, /tenants_slug_unique/);
});

test("preserved snapshot selection pins the rehearsed archive and ignores extra snapshots", () => {
  const candidate = preservedSnapshotCandidate();
  const extra = structuredClone(candidate);
  extra.metadataPath = "/safe/alavont-before-5dd5b258f0b932e9a9ea4888af00a857d7d10146-extra.dump.metadata.json";
  assert.equal(selectPreservedSnapshotMetadata([extra, candidate]), candidate);
});

test("preserved snapshot selection refuses a missing pinned snapshot", () => {
  assert.throws(() => selectPreservedSnapshotMetadata([]), /metadata is missing/);
});

test("preserved snapshot selection refuses a pinned checksum mismatch", () => {
  const candidate = preservedSnapshotCandidate();
  candidate.metadata.archiveSha256 = "a".repeat(64);
  assert.throws(() => selectPreservedSnapshotMetadata([candidate]), /checksum differs/);
});

test("preserved snapshot loading hashes the pinned archive against the approved digest", async () => {
  const backupRoot = mkdtempSync(path.join(tmpdir(), "myorder-pinned-snapshot-"));
  try {
    const candidate = preservedSnapshotCandidate();
    candidate.metadataPath = path.join(backupRoot, `${PRESERVED_SNAPSHOT.archiveName}.metadata.json`);
    const archivePath = path.join(backupRoot, PRESERVED_SNAPSHOT.archiveName);
    writeFileSync(candidate.metadataPath, `${JSON.stringify(candidate.metadata)}\n`, { mode: 0o600 });
    writeFileSync(archivePath, "not-the-approved-archive", { mode: 0o600 });
    writeFileSync(`${archivePath}.sha256`, `${PRESERVED_SNAPSHOT.archiveSha256}  ${PRESERVED_SNAPSHOT.archiveName}\n`, { mode: 0o600 });
    writeFileSync(`${archivePath}.toc`, "TABLE DATA", { mode: 0o600 });
    await assert.rejects(() => loadPreservedSnapshot(backupRoot), /archive SHA-256 differs from the approved digest/);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("preserved snapshot selection refuses the wrong release baseline", () => {
  const candidate = preservedSnapshotCandidate();
  const wrongBaseline = structuredClone(candidate);
  wrongBaseline.metadata.sourceApiImage = "sha256:" + "b".repeat(64);
  assert.throws(() => selectPreservedSnapshotMetadata([wrongBaseline]), /approved release baseline/);
});

test("rehearsal command uses only the preserved snapshot and isolated restore path", () => {
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const start = controller.indexOf('if (command === "rehearsal")');
  const end = controller.indexOf('if (command === "preflight")', start);
  const rehearsal = controller.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(rehearsal, /loadPreservedSnapshot\(backupRoot\)/);
  assert.match(rehearsal, /restoreSnapshotInIsolation\(preservedSnapshot\)/);
  assert.doesNotMatch(rehearsal, /executeProductionSequence|createSnapshot|stop-writers|start-api|start-platform-proxy/);
  assert.match(workflow, /I_AUTHORIZE_PRODUCTION_RESTORE_REHEARSAL/);
  assert.match(workflow, /rehearsal\) CONTROLLER_CONFIRMATION=REHEARSE-PRODUCTION-SNAPSHOT/);
  assert.match(workflow, /if: \$\{\{ inputs\.release_action == 'deploy' \}\}/);
});

test("production Compose is pinned to the production database, release images, volume and loopback proxy", () => {
  assert.equal(
    assertProductionConfig(expectedConfig, {
      apiImage: APPROVED_RELEASE.references.api,
      platformImage: APPROVED_RELEASE.references.platform,
      migrateImage: APPROVED_RELEASE.references.migrate,
    }),
    true,
  );
  const staging = structuredClone(expectedConfig);
  staging.name = "myorder-staging";
  assert.throws(() => assertProductionConfig(staging), /project/);
  const wrongDb = structuredClone(expectedConfig);
  wrongDb.services.api.environment.DATABASE_URL =
    "postgres://app@db:5432/myorder_staging";
  assert.throws(() => assertProductionConfig(wrongDb), /production database/);
  const missingRuntimeNginx = structuredClone(expectedConfig);
  missingRuntimeNginx.services.nginx.volumes = [];
  assert.throws(() => assertProductionConfig(missingRuntimeNginx), /nginx runtime configuration mount/);
  const wrongVolume = structuredClone(expectedConfig);
  wrongVolume.volumes.postgres_data.name = "myorder-staging_postgres_data";
  assert.throws(() => assertProductionConfig(wrongVolume), /volume/);
  const missingAuth = structuredClone(expectedConfig);
  missingAuth.services.api.environment.SESSION_SECRET = "";
  assert.throws(() => assertProductionConfig(missingAuth), /SESSION_SECRET/);
  const testClerk = structuredClone(expectedConfig);
  testClerk.services.api.environment.CLERK_SECRET_KEY = "sk_test_masked";
  assert.throws(() => assertProductionConfig(testClerk), /live instance/);
  const mismatchedClerk = structuredClone(expectedConfig);
  mismatchedClerk.services.platform.build.args.VITE_CLERK_PUBLISHABLE_KEY = `pk_live_${Buffer.from("other.example$").toString("base64url")}`;
  assert.throws(() => assertProductionConfig(mismatchedClerk), /do not match/);
  const wrongClerkProxy = structuredClone(expectedConfig);
  wrongClerkProxy.services.platform.build.args.VITE_CLERK_PROXY_URL = "https://clerk.myorder.fun";
  assert.throws(() => assertProductionConfig(wrongClerkProxy), /proxy URLs/);
  assert.equal(assertProductionConfig(expectedConfig), true);
  const disabledWoo = structuredClone(expectedConfig);
  disabledWoo.services.api.environment.WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED = "false";
  assert.throws(() => assertProductionConfig(disabledWoo), /must be explicitly enabled/);
  const missingWooPolicy = structuredClone(expectedConfig);
  delete missingWooPolicy.services.api.environment.WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED;
  assert.throws(() => assertProductionConfig(missingWooPolicy), /must be explicitly enabled/);
  const wrongRole = structuredClone(expectedConfig);
  wrongRole.services.db.environment.POSTGRES_USER = "staging_user";
  assert.throws(() => assertProductionConfig(wrongRole), /PostgreSQL role/);
  const wrongRelease = structuredClone(expectedConfig);
  wrongRelease.services.api.image = "myorder-api:other";
  assert.throws(
    () =>
      assertProductionConfig(wrongRelease, {
        apiImage: APPROVED_RELEASE.references.api,
      }),
    /frozen release/,
  );
  const wrongMigrator = structuredClone(expectedConfig);
  wrongMigrator.services.migrate.image = "myorder-migrate:other";
  assert.throws(() => assertProductionConfig(wrongMigrator, {
    apiImage: APPROVED_RELEASE.references.api,
    platformImage: APPROVED_RELEASE.references.platform,
    migrateImage: APPROVED_RELEASE.references.migrate,
  }), /Migration image/);
  const enabledPaypal = structuredClone(expectedConfig);
  enabledPaypal.services.api.environment.PAYMENT_MODE = "live";
  assert.throws(() => assertProductionConfig(enabledPaypal), /deployment secrets/);
  const enabledUberDispatch = structuredClone(expectedConfig);
  enabledUberDispatch.services.api.environment.UBER_DIRECT_DISPATCH_ENABLED =
    "true";
  assert.throws(
    () => assertProductionConfig(enabledUberDispatch),
    /Uber dispatch/,
  );
  const configuredOrderLight = structuredClone(expectedConfig);
  Object.assign(configuredOrderLight.services.api.environment, {
    ORDER_NOTIFICATION_WORKER_ENABLED: "1",
    TUYA_TENANT_ID: "10",
    TUYA_CLIENT_ID: "client",
    TUYA_CLIENT_SECRET: "secret",
    TUYA_API_BASE_URL: "https://openapi.tuyaus.com/",
    TUYA_DEVICE_ID: "device",
  });
  assert.equal(assertProductionConfig(configuredOrderLight), true);
  for (const name of ["TUYA_TENANT_ID", "TUYA_CLIENT_ID", "TUYA_CLIENT_SECRET", "TUYA_API_BASE_URL", "TUYA_DEVICE_ID"]) {
    const missing = structuredClone(configuredOrderLight);
    missing.services.api.environment[name] = "";
    assert.throws(() => assertProductionConfig(missing), /order light/);
  }
  const unapprovedTuyaHost = structuredClone(configuredOrderLight);
  unapprovedTuyaHost.services.api.environment.TUYA_API_BASE_URL = "https://example.test/";
  assert.throws(() => assertProductionConfig(unapprovedTuyaHost), /not approved/);
});

test("release deploys only digest-pinned approved artifacts with external Woo disabled", () => {
  assert.deepEqual(PRODUCTION_STEPS.slice(0, 3), [
    "validate",
    "verify-release-images",
    "validate-lineage",
  ]);
  assert.equal(PRODUCTION_STEPS.includes("build"), false);
  const overlay = readFileSync(new URL("./production-runtime-overlay.yml", import.meta.url), "utf8");
  assert.match(overlay, /image: \$\{MYORDER_API_IMAGE:\?approved API image is required\}/);
  assert.match(overlay, /image: \$\{MYORDER_PLATFORM_IMAGE:\?approved Platform image is required\}/);
  assert.match(overlay, /image: \$\{MYORDER_MIGRATE_IMAGE:\?approved Migrator image is required\}/);
  assert.equal((overlay.match(/pull_policy: never/g) ?? []).length, 3);
  assert.match(overlay, /WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED: "true"/);
  assert.match(overlay, /RECEIPT_PRINT_ENABLED: "false"/);
  assert.match(overlay, /LABEL_PRINT_ENABLED: "false"/);
  assert.match(overlay, /ORDER_NOTIFICATION_WORKER_ENABLED: \$\{ORDER_NOTIFICATION_WORKER_ENABLED:-0\}/);
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  assert.match(controller, /docker", \["image", "inspect", reference\]/);
  assert.match(controller, /docker", \["manifest", "inspect", reference\]/);
  assert.match(controller, /"--pull", "never", "--no-build"/);
  assert.doesNotMatch(controller, /compose\.args, "build"/);
});

test("reuses only the exact immutable staged release identity", () => {
  const expected = {
    sha: APPROVED_RELEASE.sha,
    tree: APPROVED_RELEASE.tree,
    archiveSha256: "a".repeat(64),
    toolingSha: "b".repeat(40),
  };
  assert.equal(assertReusableReleaseIdentity({ ...expected }, expected), true);
  for (const field of ["sha", "tree", "archiveSha256"]) {
    assert.throws(
      () =>
        assertReusableReleaseIdentity(
          { ...expected, [field]: "0".repeat(expected[field].length) },
          expected,
        ),
      /does not match/,
    );
  }
  assert.equal(
    assertReusableReleaseIdentity(
      { ...expected, toolingSha: "c".repeat(40) },
      expected,
    ),
    true,
  );
});

test("allowlists only the exact localhost Vite preview service identity", () => {
  const properties = {
    Id: "myorder-preview.service",
    ActiveState: "active",
    SubState: "running",
    User: "serveradmin",
    Group: "serveradmin",
    ExecStart:
      "{ path=/usr/bin/npm ; argv[]=/usr/bin/npm run preview -- --host 127.0.0.1 --port 4173 ; ignore_errors=no ; }",
    WorkingDirectory: "/home/serveradmin/worktrees/myorder-preview",
    FragmentPath: "/etc/systemd/system/myorder-preview.service",
    EnvironmentFiles: "",
  };
  assert.equal(
    assertKnownNonWriterService("myorder-preview.service", properties),
    true,
  );
  assert.throws(
    () =>
      assertKnownNonWriterService("myorder-preview.service", {
        ...properties,
        ExecStart:
          "{ path=/usr/bin/npm ; argv[]=/usr/bin/npm run worker ; ignore_errors=no ; }",
      }),
    /command mismatch/,
  );
  assert.throws(
    () => assertKnownNonWriterService("unknown.service", properties),
    /not an approved non-writer/,
  );
});

test("deployment ordering stops all writers and verifies the protected snapshot before migration", async () => {
  const observed = [];
  const actions = Object.fromEntries(
    PRODUCTION_STEPS.map((step) => [step, async () => observed.push(step)]),
  );
  await executeProductionSequence(actions);
  assert.deepEqual(observed, [...PRODUCTION_STEPS]);
  assert.ok(observed.indexOf("verify-release-images") < observed.indexOf("validate-lineage"));
  assert.ok(
    observed.indexOf("validate-lineage") < observed.indexOf("stop-writers"),
  );
  assert.ok(
    observed.indexOf("verify-writers-stopped") ===
      observed.indexOf("stop-writers") + 1,
  );
  assert.ok(
    observed.indexOf("snapshot") ===
      observed.indexOf("verify-writers-stopped") + 1,
  );
  assert.ok(observed.indexOf("snapshot") < observed.indexOf("verify-snapshot"));
  assert.ok(
    observed.indexOf("verify-snapshot") < observed.indexOf("restore-rehearsal"),
  );
  assert.ok(
    observed.indexOf("restore-rehearsal") < observed.indexOf("migrate"),
  );
  assert.ok(
    observed.indexOf("verify-migration") < observed.indexOf("start-api"),
  );
  assert.ok(
    observed.indexOf("verify-api") < observed.indexOf("start-platform-proxy"),
  );
});

test("writer inventory recheck ignores runtime churn but rejects identity changes", () => {
  const baseline = new Map([
    ["api", {
      id: "api-container",
      image: "myorder-api@sha256:api",
      imageId: "sha256:api",
      revision: "release-sha",
      running: true,
      restartCount: 16,
      oomKilled: false,
    }],
    ["db", {
      id: "db-container",
      image: "postgres:16",
      imageId: "sha256:db",
      revision: "db-revision",
      running: true,
      restartCount: 0,
      oomKilled: false,
    }],
  ]);
  const runtimeChanged = new Map([
    ["api", {
      ...baseline.get("api"),
      running: false,
      restartCount: 17,
    }],
    ["db", { ...baseline.get("db"), restartCount: 1 }],
  ]);
  assert.equal(sameWriterInventory(baseline, runtimeChanged), true);

  const replaced = new Map(runtimeChanged);
  replaced.set("api", { ...runtimeChanged.get("api"), id: "replacement-container" });
  assert.equal(sameWriterInventory(baseline, replaced), false);

  const wrongImage = new Map(runtimeChanged);
  wrongImage.set("api", { ...runtimeChanged.get("api"), imageId: "sha256:other" });
  assert.equal(sameWriterInventory(baseline, wrongImage), false);
});

for (const failedGate of [
  "verify-release-images",
  "validate-lineage",
  "verify-writer-inventory",
  "stop-writers",
  "verify-writers-stopped",
  "snapshot",
  "verify-snapshot",
  "restore-rehearsal",
  "migrate",
  "verify-migration",
  "start-api",
  "verify-api",
  "start-platform-proxy",
  "smoke",
]) {
  test(`failure at ${failedGate} prevents all later production actions`, async () => {
    const observed = [];
    const actions = Object.fromEntries(
      PRODUCTION_STEPS.map((step) => [
        step,
        async () => {
          observed.push(step);
          if (step === failedGate) throw new Error("injected gate failure");
        },
      ]),
    );
    await assert.rejects(
      executeProductionSequence(actions),
      /injected gate failure/,
    );
    const failedIndex = PRODUCTION_STEPS.indexOf(failedGate);
    assert.deepEqual(observed, PRODUCTION_STEPS.slice(0, failedIndex + 1));
    assert.equal(
      observed.includes("migrate") &&
        failedIndex < PRODUCTION_STEPS.indexOf("migrate"),
      false,
    );
  });
}

test("pre-ingress API verification probes the SHA-bearing health endpoint", () => {
  const source = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /fetch\('http:\/\/127\.0\.0\.1:8080\/api\/healthz'\)/);
});

test("missing production authorization is rejected by the executable entrypoint", () => {
  const source = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /rehearsal: "REHEARSE-PRODUCTION-SNAPSHOT"/,
  );
  assert.match(source, /--authorized/);
});

test("production rollback baseline matches the verified current production images", () => {
  assert.equal(PRODUCTION_BASELINE.apiImage, "sha256:282153eec3ff91adf8d4f75a9fff27524ef052b634d69be8a9c8a398be621294");
  assert.equal(PRODUCTION_BASELINE.apiRevision, "780476d673b3e71005c277ce82c202d7c9add90b");
  assert.equal(PRODUCTION_BASELINE.apiReference, `ghcr.io/ldshawver/myorder-api@${PRODUCTION_BASELINE.apiImage}`);
  assert.equal(PRODUCTION_BASELINE.apiProvenance, "runtime-identity-verified");
  assert.equal(PRODUCTION_BASELINE.platformImage, "sha256:d7c91ab1a1676533794611683f2058eeaa2b25d5f85dcb094cf60eb592573fae");
  assert.equal(PRODUCTION_BASELINE.platformRevision, PRODUCTION_BASELINE.apiRevision);
  assert.equal(PRODUCTION_BASELINE.platformReference, `ghcr.io/ldshawver/myorder-platform@${PRODUCTION_BASELINE.platformImage}`);
  assert.equal(PRODUCTION_BASELINE.platformProvenance, "runtime-identity-verified");
  assert.notEqual(PRODUCTION_BASELINE.apiImage, APPROVED_RELEASE.manifests.api);
  assert.notEqual(PRODUCTION_BASELINE.apiRevision, APPROVED_RELEASE.revisions.api);
  assert.notEqual(PRODUCTION_BASELINE.platformImage, APPROVED_RELEASE.manifests.platform);
  assert.notEqual(PRODUCTION_BASELINE.platformRevision, APPROVED_RELEASE.revisions.platform);
  assert.equal(PRODUCTION_BASELINE.nginxImage, "sha256:8b1e78743a03dbb2c95171cc58639fef29abc8816598e27fb910ed2e621e589a");
  assert.equal(PRODUCTION_BASELINE.nginxReference, "nginx:alpine");
  assert.equal(PRODUCTION_BASELINE.databaseImage, "sha256:16bc17c64a573ef34162af9298258d1aec548232985b33ed7b1eac33ba35c229");
  assert.equal(PRODUCTION_BASELINE.databaseReference, "postgres:16-alpine");
  assert.equal(PRESERVED_SNAPSHOT.sourceApiRevision, "3e5a5c833b93c0e5c345cb2d2f2f9537400d16cb");
  assert.equal(PRESERVED_SNAPSHOT.targetSha, "5dd5b258f0b932e9a9ea4888af00a857d7d10146");
  assert.equal(PRESERVED_SNAPSHOT.targetTree, "bd96df1c597e64d17c1aaa47f0d0201115a89173");
  assert.equal(PRESERVED_SNAPSHOT.archiveName, "alavont-before-5dd5b258f0b932e9a9ea4888af00a857d7d10146-20261022T103613Z.dump");
  assert.equal(PRESERVED_SNAPSHOT.archiveSha256, "059e28765fbdda27e9072497364e16b36e25e97968d4972c03326f4af2f2ac9e");
  assert.equal(PRESERVED_SNAPSHOT.rehearsalWorkflowRun, "39771000177");
  assert.deepEqual(Object.keys(APPROVED_RELEASE.manifests).sort(), ["api", "migrate", "platform"]);
  assert.deepEqual(Object.keys(APPROVED_RELEASE.configs).sort(), ["api", "migrate", "platform"]);
  assert.equal(APPROVED_RELEASE.sha, "14619576780935b30a4383927212eaefb53ecbac");
  assert.equal(APPROVED_RELEASE.tree, "d6a4a48eb01c7442d2c16fdb84493567368cf82d");
  assert.equal(APPROVED_RELEASE.manifests.api, "sha256:27e6dae1e454f84cd29443dce0e82f5570500ff83bf0e34e268b511d9aeca4f8");
  assert.equal(APPROVED_RELEASE.manifests.migrate, "sha256:436b3b5964b83764cf6c42599768c8693d8f858f83ca6d8e1059060a5d9a01be");
  assert.equal(APPROVED_RELEASE.manifests.platform, "sha256:0bfa15f22a2331d3e24b38e2f56fb0899d74ec464d309dfab134e3681adfde7f");
  assert.equal(APPROVED_RELEASE.configs.api, "sha256:1b4d5d0003d56545e249b1b29d5e99edb3df738dd4052cef19da866b3da17bfa");
  assert.equal(APPROVED_RELEASE.configs.migrate, "sha256:0f4844ff017bcd36a7e786eeb4a97c2f59ced63aef3ea887fb64e8778d426c67");
  assert.equal(APPROVED_RELEASE.configs.platform, "sha256:77a3dd389c7c5275c3c63836e62ba64420378e628d70373b24b07f7c82ba91a7");
  assert.equal(APPROVED_RELEASE.revisions.api, APPROVED_RELEASE.sha);
  assert.equal(APPROVED_RELEASE.revisions.platform, APPROVED_RELEASE.sha);
  assert.equal(APPROVED_RELEASE.revisions.migrate, APPROVED_RELEASE.sha);
  assert.equal(APPROVED_RELEASE.references.api, "ghcr.io/ldshawver/myorder-api@sha256:27e6dae1e454f84cd29443dce0e82f5570500ff83bf0e34e268b511d9aeca4f8");
  assert.equal(APPROVED_RELEASE.references.migrate, "ghcr.io/ldshawver/myorder-migrate@sha256:436b3b5964b83764cf6c42599768c8693d8f858f83ca6d8e1059060a5d9a01be");
  assert.equal(APPROVED_RELEASE.references.platform, "ghcr.io/ldshawver/myorder-platform@sha256:0bfa15f22a2331d3e24b38e2f56fb0899d74ec464d309dfab134e3681adfde7f");
  assert.deepEqual(EXPECTED_PRODUCTION_MIGRATIONS, [
    "0084_durable_checkout_quotes",
    "0085_order_fulfillment_groups",
    "0086_carrier_quotes",
    "0087_cj_fulfillment_events",
    "0088_storefront_closures",
    "0089_holiday_decorations",
    "0090_staff_active_sessions",
    "0091_customer_amounts_owed",
    "0092_shift_inventory_override_codes",
  ]);
  assert.equal(MIGRATION_0077.timestamp, "1792440000000");
  assert.equal(MIGRATION_0077.sha256, "29b98289bd97b1c4781495a93d3d034f03a0daa503a96adfda035d2a3aeecd6b");
  assert.equal(MIGRATION_0078.timestamp, "1792785600000");
  assert.equal(MIGRATION_0078.sha256, "9d62687484ce3bdea6a0b127411643125739ec198644793b247313a92b2b78a4");
  assert.equal(MIGRATION_0079.timestamp, "1793044800000");
  assert.equal(MIGRATION_0079.sha256, "04105fcffc7f6219c4059a34739d4f26d96a233aa58a8a063e80e98ba4758aa6");
  assert.equal(MIGRATION_0080.timestamp, "1793231605334");
  assert.equal(MIGRATION_0080.sha256, "b01b36c35c0cf6cf80583d8d11accd8dbd6b7a6a7e9396f0bc582f161f1f517e");
  assert.equal(MIGRATION_0081.timestamp, "1793318400000");
  assert.equal(MIGRATION_0081.sha256, "ba37c03f6d5a20a3f8a9bcbf4688a270d01bad9c58dabcf4eb85567f5e2ba521");
  assert.equal(MIGRATION_0082.timestamp, "1793404800000");
  assert.equal(MIGRATION_0082.sha256, "b44416543abd37738b96d5b5f02d1d91bbbd484bd2ee0f78459759f152fded3d");
  assert.equal(MIGRATION_0083.timestamp, "1793408400000");
  assert.equal(MIGRATION_0083.sha256, "57ea3f4656f845d903ff698c4f9143ac2f14ffef1f96d737fb6c66557abd50a4");
  assert.equal(
    mayRestoreRollbackApi({ apiStopAttempted: true, migrationStarted: false }),
    true,
  );
  assert.equal(
    mayRestoreRollbackApi({ apiStopAttempted: true, migrationStarted: true }),
    false,
  );
  assert.equal(
    mayRestoreRollbackApi({ apiStopAttempted: false, migrationStarted: false }),
    false,
  );
});

test("candidate builder is frozen to the exact source selected for immutable image construction", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/build-production-platform.yml", import.meta.url),
    "utf8",
  );
  const sha = workflow.match(/^      SOURCE_SHA: ([a-f0-9]{40})$/m)?.[1];
  assert.ok(sha);
  assert.match(workflow, /^      SOURCE_TREE: [a-f0-9]{40}$/m);
  assert.match(workflow, new RegExp(`ref: ${sha}`));
  assert.equal(workflow.match(new RegExp(sha, "g"))?.length, 5);
  assert.ok(workflow.includes('test "$(git rev-parse HEAD)" = "$SOURCE_SHA"'));
  assert.ok(workflow.includes('test "$(git rev-parse HEAD^{tree})" = "$SOURCE_TREE"'));
  assert.match(workflow, /V2\.2\.19/);
  assert.doesNotMatch(workflow, /:latest(?:\s|$)/);
  assert.match(workflow, /\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
});

test("migration lineage accepts only the reviewed 0092 continuation", () => {
  const ledger = (applied, pending, counts) => [
    ...applied.map(tag => `[migration-ledger] APPLIED ${tag} hash`),
    ...pending.map(tag => `[migration-ledger] PENDING ${tag} hash`),
    `[migration-ledger] recognized lineage preserved: ${counts}`,
  ].join("\n") + "\n";
  const tags = EXPECTED_PRODUCTION_MIGRATIONS;
  const predecessor = tags.slice(0, -1);
  const migration = tags.slice(-1);
  assert.equal(classifyMigrationLineage(ledger(tags, [], "67/67")), "applied");
  assert.equal(classifyMigrationLineage(ledger(APPLIED_PRODUCTION_MIGRATIONS, [], "71/71")), "applied");
  assert.equal(classifyMigrationLineage(ledger(predecessor, migration, "66/67")), "pending");
  assert.throws(() => classifyMigrationLineage(ledger([], tags, "58/67")), /exact 66-row/);
  assert.throws(() => classifyMigrationLineage(ledger(predecessor, [], "66/67")), /exact 66-row/);
  assert.throws(() => classifyMigrationLineage(ledger(predecessor.slice(1), migration, "66/67")), /exact 66-row/);
  assert.throws(() => classifyMigrationLineage(ledger(APPLIED_PRODUCTION_MIGRATIONS.slice(0, -1), [], "70/71")), /exact 66-row/);
});

test("Zappy release accepts only the pinned 0097 continuation", () => {
  const tag = "0097_zappy_support_chat";
  const ledger = (applied, pending, counts) => [
    ...applied.map(name => `[migration-ledger] APPLIED ${name} hash`),
    ...pending.map(name => `[migration-ledger] PENDING ${name} hash`),
    `[migration-ledger] recognized lineage preserved: ${counts}`,
  ].join("\n");
  const classify = output => classifyMigrationLineage(output, { zappyRelease: true });
  assert.equal(classify(ledger(APPLIED_PRODUCTION_MIGRATIONS, [tag], "71/72")), "pending");
  assert.equal(classify(ledger([...APPLIED_PRODUCTION_MIGRATIONS, tag], [], "72/72")), "applied");
  assert.throws(() => classify(ledger(APPLIED_PRODUCTION_MIGRATIONS, [], "71/71")), /71\/72 Zappy predecessor/);
  assert.throws(() => classify(ledger(APPLIED_PRODUCTION_MIGRATIONS.slice(1), [tag], "71/72")), /71\/72 Zappy predecessor/);
  assert.throws(() => classify(ledger(APPLIED_PRODUCTION_MIGRATIONS, [tag, "0098_unknown"], "71/73")), /71\/72 Zappy predecessor/);
  assert.throws(() => classify(ledger(APPLIED_PRODUCTION_MIGRATIONS, ["0097_other"], "71/72")), /71\/72 Zappy predecessor/);
});

test("scheduled campaign release only accepts exact ordered 72→74 / 73→74 or fully applied 74", () => {
  const support="0097_zappy_support_chat", csr="0098_csr_claim_alerts", campaign="0099_zappy_scheduled_campaigns";
  const base=[...APPLIED_PRODUCTION_MIGRATIONS,support];
  const ledger=(applied,pending,counts)=>[
    ...applied.map(tag=>`[migration-ledger] APPLIED ${tag} hash`),
    ...pending.map(tag=>`[migration-ledger] PENDING ${tag} hash`),
    `[migration-ledger] recognized lineage preserved: ${counts}`,
  ].join("\n");
  const classify=output=>classifyMigrationLineage(output,{zappyCampaignRelease:true});
  assert.equal(classify(ledger(base,[csr,campaign],"72/74")),"pending");
  assert.equal(classify(ledger([...base,csr],[campaign],"73/74")),"pending");
  assert.equal(classify(ledger([...base,csr,campaign],[],"74/74")),"applied");
  for(const output of [
    ledger(base,[campaign,csr],"72/74"),ledger(base,[campaign],"72/74"),
    ledger([...base,campaign],[csr],"73/74"),ledger([...base,csr],[],"73/74"),
    ledger([...base,campaign],[],"74/74"),ledger(base.slice(1),[csr,campaign],"72/74"),
    ledger(base,[csr,campaign,"0100_unknown"],"72/75"),
    ledger(base.slice(0,-1),[support,csr,campaign],"71/74"),
    ledger(base,[csr,campaign],"72/74")+"\n[migration-ledger] recognized lineage preserved: 74/74",
  ])assert.throws(()=>classify(output),/reviewed ordered 72\/74/);
});

test("campaign physical predecessor guard requires exact absent/present schema boundaries",()=>{
  assert.match(campaignMigrationSchemaSql(72),/recipient_shift_id.*is_nullable|column_name='recipient_shift_id'/);
  assert.match(campaignMigrationSchemaSql(72),/order_notification_jobs_claim_due_idx'\) IS NULL/);
  assert.match(campaignMigrationSchemaSql(73),/order_notification_jobs_claim_due_idx/);
  assert.match(campaignMigrationSchemaSql(73),/zappy_campaigns'\) IS NULL/);
  assert.match(campaignMigrationSchemaSql(74),/PRIMARY KEY \(tenant_id, campaign_id, user_id, session_hash\)/);
  assert.match(campaignMigrationSchemaSql(74),/FOREIGN KEY \(tenant_id, user_id\) REFERENCES users/);
  assert.throws(()=>campaignMigrationSchemaSql(71),/Unknown/);
  assert.throws(()=>campaignMigrationSchemaSql(75),/Unknown/);
  assert.doesNotMatch(releaseRepresentativeCountsSql(51),/order_notification_jobs/);
  assert.match(releaseRepresentativeCountsSql(72),/order_notification_jobs/);
  assert.doesNotMatch(releaseRepresentativeCountsSql(73),/zappy_campaigns/);
  assert.match(releaseRepresentativeCountsSql(74),/zappy_campaign_impressions/);
});

test("rollout preserves active SMS and only restores the unchanged pre-migration notification worker",()=>{
  const baseline={workerEnabled:"1",smsEnabledTenantCount:1,candidateSmsEnabled:"true",ledgerRows:72,newClaimJobs:0};
  assert.equal(assertLegacySmsRollbackBoundary(baseline),true);
  assert.equal(assertLegacySmsRollbackBoundary({...baseline,smsEnabledTenantCount:0,candidateSmsEnabled:"false"}),true);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,candidateSmsEnabled:"false"}),/disable active tenant SMS/);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,ledgerRows:73}),/Old notification worker must not restart/);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,ledgerRows:74}),/Old notification worker must not restart/);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,newClaimJobs:1}),/Old notification worker must not restart/);
  assert.equal(assertLegacySmsRollbackBoundary({...baseline,ledgerRows:73,willRun:false}),true);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,workerEnabled:undefined}),/Cannot verify/);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,smsEnabledTenantCount:-1}),/Cannot verify/);
  assert.throws(()=>assertLegacySmsRollbackBoundary({...baseline,ledgerRows:71}),/Cannot verify/);
});

const syntheticSmsConfig = {
  SMS_ENABLED:"true",PUSH_ENABLED:"false",ORDER_NOTIFICATION_WORKER_ENABLED:"1",
  TWILIO_ACCOUNT_SID:"AC"+"a".repeat(32), TWILIO_AUTH_TOKEN:"b".repeat(32), TWILIO_PHONE_NUMBER:"+15550001111",
};

test("CSR SMS enablement requires exact flags, active worker and well-formed provider configuration",()=>{
  assert.equal(assertCsrNotificationConfig(syntheticSmsConfig),true);
  for(const name of ["TWILIO_ACCOUNT_SID","TWILIO_AUTH_TOKEN","TWILIO_PHONE_NUMBER","ORDER_NOTIFICATION_WORKER_ENABLED"]){
    assert.throws(()=>assertCsrNotificationConfig({...syntheticSmsConfig,[name]:""}),/configuration is incomplete/);
  }
  assert.throws(()=>assertCsrNotificationConfig({...syntheticSmsConfig,PUSH_ENABLED:"true"}),/VAPID configuration/);
  const keys=createECDH("prime256v1");
  keys.generateKeys();
  const enabled={...syntheticSmsConfig,PUSH_ENABLED:"true",VAPID_PUBLIC_KEY:keys.getPublicKey().toString("base64url"),
    VAPID_PRIVATE_KEY:Buffer.from(keys.getPrivateKey().toString("hex").padStart(64,"0"),"hex").toString("base64url"),VAPID_SUBJECT:"mailto:support@myorder.fun"};
  assert.equal(assertCsrNotificationConfig(enabled,{requireActivation:true}),true);
  assert.throws(()=>assertCsrNotificationConfig(syntheticSmsConfig,{requireActivation:true}),/requires active CSR/);
  for(const flag of ["SMS_ENABLED","PUSH_ENABLED"]) assert.throws(()=>assertCsrNotificationConfig({...enabled,[flag]:"false"},{requireActivation:true}),/requires active CSR/);
  for(const invalid of [{VAPID_PRIVATE_KEY:"wrong-key"},{VAPID_SUBJECT:"https://example.com"},{VAPID_PUBLIC_KEY:"bad"}])
    assert.throws(()=>assertCsrNotificationConfig({...enabled,...invalid}),/VAPID configuration/);
  for(const flag of ["PUSH_ENABLED","SMS_ENABLED"]){
    const missing=structuredClone(expectedConfig);delete missing.services.api.environment[flag];
    assert.throws(()=>assertProductionConfig(missing),/CSR push and SMS flags must be explicit/);
  }
});

test("CSR provider readiness uses read-only authenticated exact sender verification and fails closed",async()=>{
  const calls=[];
  const account=syntheticSmsConfig.TWILIO_ACCOUNT_SID;
  const sender={account_sid:account,phone_number:syntheticSmsConfig.TWILIO_PHONE_NUMBER,capabilities:{sms:true}};
  function fetchFor(overrides={}) {
    return async(url, options)=>{
      calls.push({url,options});
      return new Response(JSON.stringify(url.includes("IncomingPhoneNumbers")
        ? {incoming_phone_numbers:[{...sender,...overrides.sender}]}
        : {sid:account,status:"active",type:"Full",...overrides.account}),{status:200});
    };
  }
  assert.equal(await verifyCsrSmsProviderReadiness(syntheticSmsConfig,fetchFor()),true);
  assert.equal(calls.length,2);
  assert.ok(calls.every(({url,options})=>url.startsWith("https://api.twilio.com/") && options.method==="GET" && options.redirect==="error"));
  assert.equal(await verifyCsrSmsProviderReadiness({...syntheticSmsConfig,SMS_ENABLED:"false"},()=>assert.fail("disabled provider called")),false);
  for(const overrides of [{account:{status:"suspended"}},{account:{type:"Trial"}},{sender:{capabilities:{sms:false}}},{sender:{phone_number:"+15550009999"}}]){
    await assert.rejects(verifyCsrSmsProviderReadiness(syntheticSmsConfig,fetchFor(overrides)),/provider account\/sender readiness was not verified/);
  }
  await assert.rejects(verifyCsrSmsProviderReadiness(syntheticSmsConfig,async()=>{throw Error("secret response")}),/provider account\/sender readiness was not verified/);
});

test("approved image gate keeps manifest, repository, config and metadata identities separate", () => {
  const reference = APPROVED_RELEASE.references.api;
  const image = {
    Id: APPROVED_RELEASE.manifests.api,
    RepoDigests: [reference],
    Os: "linux",
    Architecture: "amd64",
    Config: {
      Labels: {
        "org.opencontainers.image.revision": APPROVED_RELEASE.sha,
        "com.myorder.deploy-sha": APPROVED_RELEASE.sha,
      },
    },
  };
  const manifest = { config: { digest: APPROVED_RELEASE.configs.api } };

  assert.equal(assertApprovedImageMetadata({ service: "api", reference, image, manifest }), true);
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference: reference.replace("myorder-api", "other"), image, manifest }),
    /repository manifest reference/,
  );
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference, image: { ...image, RepoDigests: [] }, manifest }),
    /immutable digest reference/,
  );
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference, image: { ...image, Id: "sha256:wrong" }, manifest }),
    /local image identity/,
  );
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference, image, manifest: { config: { digest: "sha256:wrong" } } }),
    /config digest/,
  );
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference, image: { ...image, Architecture: "arm64" }, manifest }),
    /image metadata/,
  );
  assert.throws(
    () => assertApprovedImageMetadata({ service: "api", reference, image: { ...image, Config: { Labels: {} } }, manifest }),
    /image metadata/,
  );
});

test("production PayPal readiness accepts only audited, decryptable live tenant configuration", () => {
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(12, 3);
  const config = {
    version: 1,
    enabled: true,
    environment: "live",
    clientId: "live-client",
    clientSecret: "live-secret",
    webhookId: "live-webhook",
  };
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(config), "utf8"),
    cipher.final(),
  ]);
  const ciphertext = `enc:v1:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`;
  const decrypted = decryptProductionPayPalSettings(ciphertext, key.toString("hex"));
  const ready = [{ tenantId: 1, paypalEnabled: true, connectionReady: true, config: decrypted }];
  assert.equal(assertProductionPayPalReadiness(ready), true);
  assert.throws(() => decryptProductionPayPalSettings(ciphertext, Buffer.alloc(32, 8).toString("hex")), /cannot be decrypted/);
  assert.throws(() => assertProductionPayPalReadiness([]), /no configured tenant/);
  assert.throws(() => assertProductionPayPalReadiness([{ ...ready[0], paypalEnabled: false }]), /not enabled/);
  assert.throws(() => assertProductionPayPalReadiness([{ ...ready[0], connectionReady: false }]), /within 24 hours/);
  assert.throws(() => assertProductionPayPalReadiness([{ ...ready[0], config: { ...config, environment: "sandbox" } }]), /live configuration/);
  assert.throws(() => assertProductionPayPalReadiness([{ ...ready[0], config: { ...config, extra: true } }]), /schema/);
  assert.throws(() => assertProductionPayPalReadiness([{ ...ready[0], config: { ...config, webhookId: "" } }]), /webhookId/);
});

test("expired PayPal UI evidence requires an actual bounded live OAuth test; never a charge", async () => {
  const config = { version: 1, enabled: true, environment: "live", clientId: "live-client", clientSecret: "live-secret", webhookId: "live-webhook" };
  const ready = { tenantId: 1, paypalEnabled: true, connectionReady: true, config, ciphertext: "fixture", configurationChangedAt: "2026-12-22" };
  const stale = { ...ready, connectionReady: false };
  const calls = [];
  const provider = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ access_token: "synthetic-token", expires_in: 300 }));
  };
  assert.deepEqual(await verifyFreshProductionPayPalReadiness([ready], () => { throw Error("unexpected reload"); }, provider), []);
  assert.equal(calls.length, 0);
  assert.deepEqual(await verifyFreshProductionPayPalReadiness([stale], () => [stale], provider), [1]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api-m.paypal.com/v1/oauth2/token");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, "grant_type=client_credentials");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers.Authorization, "Basic " + Buffer.from("live-client:live-secret").toString("base64"));
  assert.equal(stale.connectionReady, false);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [stale], async () => new Response("sensitive", { status: 401 })), /^Error: Production PayPal live connection test failed$/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [stale], async () => { throw Error("sensitive"); }), /^Error: Production PayPal live connection test failed$/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [stale], async () => new Response("{}")), /connection test failed/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [stale], async () => new Response("x".repeat(65537))), /connection test failed/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [{ ...stale, configurationChangedAt: "2026-12-23" }], provider), /configuration changed/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale], () => [{ ...stale, ciphertext: "changed" }], provider), /configuration changed/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([{ ...stale, config: { ...config, environment: "sandbox" } }], () => [stale], () => { throw Error("must not call provider"); }), /live configuration/);
  await assert.rejects(verifyFreshProductionPayPalReadiness([stale, { ...stale, tenantId: 2 }], () => [stale], provider), /configuration changed/);
});

test("approved P0 patch identity and rerun semantics are verified without changing the Drizzle ledger", () => {
  const sql = readFileSync(new URL("./hotfix-owner-approval.sql", import.meta.url), "utf8");
  const digest = createHash("sha256").update(sql).digest("hex");
  assert.equal(digest, "cd496d318643c3f485a563445ae5d3f59b3f4ea79d991108b2e7c17dd83db54a");
  assert.match(sql, /ADD COLUMN IF NOT EXISTS approved_by_clerk_id/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS approved_at/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS users_owner_approval_provenance_idx/);
  assert.match(sql, /ON CONFLICT \(migration_id\) DO NOTHING/);
  assert.doesNotMatch(sql, /drizzle\.__drizzle_migrations/);
});

test("migration verifier checks physical 0077-through-0092 effects and release gates bind the exact lineage", () => {
  const validator = readFileSync(new URL("../lib/db/scripts/validate-migration-ledger.ts", import.meta.url), "utf8");
  const controller = readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8");
  const guard = readFileSync(new URL("./safe-compose.mjs", import.meta.url), "utf8");
  assert.match(validator, /applied\.has\(49\)/);
  assert.match(validator, /applied\.has\(50\)/);
  assert.match(validator, /applied\.has\(51\)/);
  assert.match(validator, /0075 catalogue variant physical effects/);
  assert.match(validator, /0076 WooCommerce webhook physical effects/);
  assert.match(validator, /woocommerce_webhook_events_pkey/);
  assert.match(controller, /verifyP0Schema\(compose\)/);
  assert.match(controller, /recognized lineage preserved: 66\/67/);
  assert.match(controller, /recognized lineage preserved: 67\/67/);
  assert.match(controller, /Migration 0077 reconciliation schema/);
  assert.match(controller, /Migration 0078 repair evidence schema/);
  assert.match(controller, /Migration 0079 verified zero opening-count constraint/);
  assert.match(controller, /Migration 0080 closeout accounting schema/);
  assert.match(controller, /Migration 0081 inventory accountability schema/);
  assert.match(controller, /Migration 0082 pickup scheduling schema/);
  assert.match(controller, /Migration 0083 Uber quote settings schema/);
  assert.match(controller, /contype IN \('p','f','u'\)\)=5/);
  assert.match(controller, /FOREIGN KEY \(actor_user_id\) REFERENCES users\(id\)/);
  assert.match(controller, /Isolated migration \$\{migration\.tag\.slice\(0, 4\)\} rehearsal failed/);
  assert.match(controller, /--single-transaction/);
  assert.match(controller, /Migration 0077-through-0092 rehearsal changed representative production data counts/);
  assert.match(guard, /recognized lineage preserved: 49\/51/);
  assert.match(guard, /appliedMigrations\.length === 51/);
  assert.match(guard, /hasPendingMigrations/);
  assert.match(guard, /users_owner_approval_provenance_idx/);
  assert.match(guard, /wooExternalEnabled/);
  assert.match(guard, /wc_consumer_key IS NOT NULL AND wc_consumer_secret IS NOT NULL/);
});

test("production workflow uses versioned release archives and never deletes or synchronizes into the live checkout", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/deploy.yml", import.meta.url),
    "utf8",
  );
  const runner = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(workflow, /rsync[^\n]*--delete|rsync\s+-[^\n]*delete/);
  assert.match(workflow, /git archive/);
  assert.ok(workflow.includes("test ! -L '${DEPLOY_PATH}'"));
  assert.match(
    workflow,
    /test ! -L '\$\{DEPLOY_PATH\}\/incoming\/\$\{RELEASE_ARCHIVE_NAME\}'/,
  );
  assert.match(runner, /releases/);
  assert.match(runner, /"--extract"/);
  assert.match(runner, /"--directory",\s*unpackRoot/);
  assert.match(runner, /renameSync\(unpackRoot, releaseRoot\)/);
  assert.match(runner, /lstatSync\(current\)/);
  assert.match(runner, /info\.isSymbolicLink\(\)/);
  assert.match(
    runner,
    /Deployment controller is outside its versioned production control directory/,
  );
  assert.match(runner, /docker",\s*\["cp", `\$\{apiId\}:/);
  assert.match(runner, /Print asset preservation check failed:/);
  assert.match(runner, /--no-same-owner/);
  assert.match(runner, /archive-entry-path/);
  assert.match(runner, /destination-content-mismatch/);
  assert.doesNotMatch(runner, /rsync|--delete/);
  assert.match(runner, /\/opt\/alavont\/shared\/print-assets/);
  assert.match(runner, /\/opt\/alavont\/deploy\/nginx\/nginx\.conf/);
  assert.match(workflow, /production-release\.mjs/);
  assert.doesNotMatch(workflow, /git merge-base --is-ancestor "\$\{RELEASE_SHA\}" "\$\{TOOLING_SHA\}"/);
  assert.ok(workflow.includes('git cat-file -e "${TOOLING_SHA}^{commit}"'));
  assert.ok(workflow.includes('TOOLING_SHA: ${{ github.sha }}'));
  assert.doesNotMatch(workflow, /git show "\$\{GITHUB_SHA\}:artifacts\/api-server\/src\/routes\/__tests__\/myorder-pos-stabilization-static\.test\.ts"/);
  assert.ok(workflow.includes('test "${RELEASE_SHA}" = "${PINNED_RELEASE_SHA}"'));
  assert.ok(workflow.includes('test "${RELEASE_TREE}" = "${PINNED_RELEASE_TREE}"'));
  assert.doesNotMatch(workflow, /writeFileSync\(\s*testPath/);
  assert.ok(workflow.includes('git show "${GITHUB_SHA}:.github/workflows/deploy.yml"'));
  assert.ok(workflow.includes('git show "${GITHUB_SHA}:deploy/production-release.mjs"'));
  assert.doesNotMatch(workflow, /git show "HEAD:(?:artifacts\/api-server\/src\/routes\/__tests__\/myorder-pos-stabilization-static\.test\.ts|\.github\/workflows\/deploy\.yml|deploy\/production-release\.mjs)"/);
  assert.ok(workflow.includes('git show "${TOOLING_SHA}:deploy/production-release.mjs"'));
  assert.ok(workflow.includes('git show "${TOOLING_SHA}:deploy/production-runtime-overlay.yml"'));
  assert.ok(workflow.includes('"${TOOLING_ROOT}/production-release.mjs"'));
  assert.ok(workflow.includes('"${TOOLING_ROOT}/production-runtime-overlay.yml"'));
  assert.ok(workflow.includes('TOOLING_CONTROLLER_SHA256="$(sha256sum'));
  assert.ok(workflow.includes('TOOLING_OVERLAY_SHA256="$(sha256sum'));
  assert.ok(workflow.includes('test -f \\"\\$controller\\" && test ! -L \\"\\$controller\\"'));
  assert.ok(workflow.includes('test -f \\"\\$overlay\\" && test ! -L \\"\\$overlay\\"'));
  assert.ok(workflow.includes("= '${TOOLING_CONTROLLER_SHA256}'"));
  assert.ok(workflow.includes("= '${TOOLING_OVERLAY_SHA256}'"));
  assert.ok(workflow.includes('case "${TOOLING_TRANSFER_MODE}" in'));
  assert.ok(workflow.includes('*) echo "Refusing unknown tooling transfer mode" >&2; exit 1 ;;'));
  assert.ok(workflow.includes('if [[ "${TOOLING_TRANSFER_MODE}" == "install" ]]'));
  assert.ok(workflow.includes("Reusing hash-verified immutable deployment tooling"));
  assert.ok(workflow.includes("name: Stage immutable replacement API, migrator and Platform images"));
  assert.ok(workflow.includes(`REPLACEMENT_API_REFERENCE: ${APPROVED_RELEASE.references.api}`));
  assert.ok(workflow.includes(`REPLACEMENT_MIGRATE_REFERENCE: ${APPROVED_RELEASE.references.migrate}`));
  assert.ok(workflow.includes(`REPLACEMENT_PLATFORM_REFERENCE: ${APPROVED_RELEASE.references.platform}`));
  assert.ok(workflow.includes("docker pull '${REPLACEMENT_PLATFORM_REFERENCE}'"));
  assert.ok(workflow.includes("Pulled API manifest identity: %s; config identity: %s"));
  assert.ok(workflow.includes("Pulled migrator manifest identity: %s; config identity: %s"));
  assert.ok(workflow.includes("Pulled Platform manifest identity: %s; config identity: %s"));
  assert.ok(workflow.includes(`test \\"\\$api_id\\" = '${APPROVED_RELEASE.manifests.api}'`));
  assert.ok(workflow.includes(`test \\"\\$api_config\\" = '${APPROVED_RELEASE.configs.api}'`));
  assert.ok(workflow.includes(APPROVED_RELEASE.manifests.platform));
  assert.ok(workflow.includes("{{range .RepoDigests}}{{println .}}{{end}}"));
  assert.ok(workflow.includes("grep -Fx"));
});

test("production SSH uses an ephemeral Tailscale route and pinned SSH host identity only", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/deploy.yml", import.meta.url),
    "utf8",
  );
  const joinTailscale = workflow.indexOf("uses: tailscale/github-action@v4");
  const routeCheck = workflow.indexOf(
    "Verify Tailscale route to production SSH",
  );
  const sshPreflight = workflow.indexOf("name: Verify SSH access");
  assert.ok(
    joinTailscale >= 0 &&
      routeCheck > joinTailscale &&
      sshPreflight > routeCheck,
  );
  assert.match(
    workflow,
    /oauth-client-id: \$\{\{ secrets\.TS_OAUTH_CLIENT_ID \}\}/,
  );
  assert.match(workflow, /oauth-secret: \$\{\{ secrets\.TS_OAUTH_SECRET \}\}/);
  assert.match(workflow, /tags: tag:github-actions/);
  assert.match(workflow, /VPS_TAILSCALE_HOST: 100\.85\.15\.43/);
  assert.ok(workflow.includes('nc -z -w 5 "${VPS_TAILSCALE_HOST}" "${VPS_PORT}"'));
  assert.doesNotMatch(
    workflow,
    /VPS_HOST_FALLBACK|SELECTED_VPS_HOST=\$\{VPS_HOST\}/,
  );
  assert.doesNotMatch(workflow, /ssh-keyscan|StrictHostKeyChecking=accept-new/);
  assert.ok(workflow.includes('ssh-keygen -F "${VPS_SSH_HOST_KEY_ALIAS}" -f ~/.ssh/known_hosts'));
  assert.match(workflow, /StrictHostKeyChecking=yes/);
  assert.ok(workflow.includes('HostKeyAlias=${VPS_SSH_HOST_KEY_ALIAS}'));
  assert.match(
    workflow,
    /VPS_PRIVATE_KEY: \$\{\{ secrets\.VPS_SSH_KEY \|\| secrets\.VPS_SECRET_KEY \}\}/,
  );
  assert.match(
    workflow,
    new RegExp(`RELEASE_BASE_SHA: ${FROZEN_RELEASE.sha}`),
  );
  assert.match(
    workflow,
    /RELEASE_SHA: \$\{\{ inputs\.release_sha \}\}/,
  );
  assert.match(workflow, /RELEASE_TREE: \$\{\{ inputs\.release_tree \}\}/);
  const globalEnv = workflow.match(/^env:\n((?:[ \t]+.*\n|\n)*)/m)?.[1] ?? "";
  assert.equal(APPROVED_RELEASE.sha, "14619576780935b30a4383927212eaefb53ecbac");
  assert.equal(APPROVED_RELEASE.tree, "d6a4a48eb01c7442d2c16fdb84493567368cf82d");
  for (const [key, value] of [["SHA", APPROVED_RELEASE.sha], ["TREE", APPROVED_RELEASE.tree]]) {
    const pin = `PINNED_RELEASE_${key}`;
    assert.deepEqual(globalEnv.match(new RegExp(`^  ${pin}: ([a-f0-9]{40})$`, "gm")), [`  ${pin}: ${value}`]);
    assert.equal(workflow.match(new RegExp(`\\b${pin}\\s*[:=]`, "g"))?.length, 1);
    assert.ok(workflow.includes(`          test "\${RELEASE_${key}}" = "\${${pin}}"\n`));
    assert.ok(workflow.includes(`RELEASE_${key}: \${{ github.event_name == 'workflow_dispatch' && inputs.release_${key.toLowerCase()} || '${value}' }}`));
  }
  assert.ok(workflow.includes('ref: ${{ env.RELEASE_SHA }}'));
  assert.match(workflow, /name: Release controller tests/);
  assert.match(workflow, /needs: \[test, release-tooling\]/);
  assert.match(workflow, /branches:\n\s+- "release-tooling\/\*\*"/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, new RegExp(`RELEASE_BASE_TREE: ${FROZEN_RELEASE.tree}`));
  assert.ok(workflow.includes('git rev-parse "${RELEASE_BASE_SHA}^{tree}"'));
  assert.ok(workflow.includes('git merge-base --is-ancestor "${RELEASE_BASE_SHA}" "${RELEASE_SHA}"'));
  assert.match(workflow, /MYORDER-RELEASE-IDENTITY\.json/);
  assert.match(readFileSync(new URL("./production-release.mjs", import.meta.url), "utf8"), /assertReleaseIdentityManifest\(packagedIdentity, \{ sha, tree \}\)/);
});

test("SSH connectivity diagnostic is pinned, secret-backed, and read-only", () => {
  const workflow = readFileSync(
    new URL(
      "../.github/workflows/ssh-connectivity-diagnostic.yml",
      import.meta.url,
    ),
    "utf8",
  );
  const joinTailscale = workflow.indexOf("uses: tailscale/github-action@v4");
  const identityCheck = workflow.indexOf(
    "Verify runner has Tailscale identity",
  );
  const routeCheck = workflow.indexOf(
    "Verify only the pinned Tailscale SSH route",
  );
  const hostCheck = workflow.indexOf(
    "Validate pinned SSH host identity and install key",
  );
  const readOnlySsh = workflow.indexOf("Run read-only SSH connectivity check");
  const baselineInspection = workflow.indexOf("Inspect production runtime and migration baseline read-only");
  assert.ok(
    joinTailscale >= 0 &&
      identityCheck > joinTailscale &&
      routeCheck > identityCheck &&
      hostCheck > routeCheck &&
      readOnlySsh > hostCheck &&
      baselineInspection > readOnlySsh,
  );
  assert.match(workflow, /tags: tag:github-actions/);
  assert.match(workflow, /VPS_TAILSCALE_HOST: 100\.85\.15\.43/);
  assert.match(
    workflow,
    /TS_OAUTH_CLIENT_ID: \$\{\{ secrets\.TS_OAUTH_CLIENT_ID \}\}/,
  );
  assert.match(
    workflow,
    /TS_OAUTH_SECRET: \$\{\{ secrets\.TS_OAUTH_SECRET \}\}/,
  );
  assert.match(workflow, /tailscale ip -4/);
  assert.match(workflow, /nc -z -w 5 "\$VPS_TAILSCALE_HOST" "\$VPS_PORT"/);
  assert.match(workflow, /ssh-keygen -F "\$VPS_SSH_HOST_KEY_ALIAS"/);
  assert.match(workflow, /StrictHostKeyChecking=yes/);
  assert.match(workflow, /HostKeyAlias=\$VPS_SSH_HOST_KEY_ALIAS/);
  assert.match(workflow, /CI SSH connectivity verified/);
  assert.doesNotMatch(
    workflow,
    /ssh-keyscan|accept-new|scp |rsync |production-release\.mjs/,
  );
  assert.doesNotMatch(
    workflow,
    /docker compose|migrate|pg_dump|curl .*api/,
  );
  assert.match(workflow, /SELECT count\(\*\).*drizzle\.__drizzle_migrations/);
  assert.doesNotMatch(workflow, /\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i);
  assert.match(workflow, /environment: production/);
});

test("migration runner holds one database advisory lock across validation and transactional migration", () => {
  const migrator = readFileSync(
    new URL("../lib/db/scripts/migrate-verified.ts", import.meta.url),
    "utf8",
  );
  assert.match(migrator, /pg_advisory_lock\(1299805539, 20261003\)/);
  assert.match(migrator, /db\.dialect\.migrate\(pendingIndices\.map/);
  assert.match(
    migrator,
    /finally\s*\{[\s\S]*pg_advisory_unlock\(1299805539, 20261003\)/,
  );
  assert.match(migrator, /main\(\)\.catch/);
});

test("unexpected production DB writer services fail closed before shutdown/migration", () => {
  const runner = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    runner,
    /const expected = \["api", "db", "migrate", "nginx", "platform"\]/,
  );
  assert.match(runner, /Unexpected production project services/);
  assert.match(
    runner,
    /Potential external production writer\/scheduler exists/,
  );
  assert.match(runner, /Production database still has/);
});

test("maintenance closes ingress during database work and checks the API privately before reopening", () => {
  const runner = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.match(runner, /run\("docker", \["stop", nginxId\]\)/);
  assert.match(runner, /run\("docker", \["stop", apiId\]\)/);
  assert.ok(
    runner.indexOf('run("docker", ["stop", nginxId])') <
      runner.indexOf('run("docker", ["stop", apiId])'),
  );
  assert.match(runner, /waitForApiContainer\(compose, sha\)/);
  assert.match(
    runner,
    /\.\.\.compose\.args, "ps", "--all", "--quiet", "api"\],\s*\{ env: releaseComposeEnvironment\(\) \}/,
  );
  assert.match(runner, /Production ingress proxy did not stop/);
  assert.ok(
    runner.indexOf('"verify-api": async () => waitForApiContainer') <
      runner.indexOf('"start-platform-proxy": async () =>'),
  );
});

test("application startup does not trigger Woo synchronization or Uber dispatch", () => {
  const startup = readFileSync(
    new URL("../artifacts/api-server/src/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(startup, /startFeedbackArchiveScheduler\(\)/);
  assert.match(startup, /startOrderNotificationWorker\(\)/);
  assert.doesNotMatch(
    startup,
    /syncPending|dispatchPendingUberDelivery|createUberDelivery|createWooOrder|fetchWooSafely/,
  );
  const runner = readFileSync(
    new URL("./production-release.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(runner, /fetch\([^\n]*(woocommerce|uber)/i);
});


test("post-migration resume accepts only exact approved runtime identities", () => {
  assert.equal(assertCustomerAlertRuntimeBoundary({rows:77,state:"applied"},true,false),true);
  assert.equal(assertCustomerAlertRuntimeBoundary({rows:77,state:"applied"},false,true),true);
  for(const [boundary,baseline,approved] of [
    [{rows:76,state:"pending"},false,true],
    [{rows:76,state:"pending"},true,false],
    [{rows:77,state:"applied"},false,false],
    [{rows:77,state:"applied"},true,true],
    [{rows:75,state:"pending"},true,false],
  ]) assert.throws(()=>assertCustomerAlertRuntimeBoundary(boundary,baseline,approved),/no migration permitted/);
  const controller=readFileSync(new URL("./production-release.mjs",import.meta.url),"utf8");
  assert.match(controller,/current\?\.image===approvedImageReference\("api"\)/);
  assert.match(controller,/platform\?\.image!==PRODUCTION_BASELINE.platformReference/);
  assert.match(controller,/unresolved processing jobs/);
});


test("the pinned SSH firewall is a non-writer only with the reviewed command and rules", () => {
  const properties = {
    Id: "myorder-ssh-guard.service", ActiveState: "active", SubState: "exited", Type: "oneshot",
    FragmentPath: "/etc/systemd/system/myorder-ssh-guard.service",
    ExecStart: "{ path=/usr/sbin/nft ; argv[]=/usr/sbin/nft -f /etc/myorder-ssh-guard.nft ; }",
    rulesSha256: "5b111498d9d31d53313e04c825fb786a3e062e40364726a87a230ad994cb5a5b",
  };
  assert.equal(assertKnownNonWriterService(properties.Id, properties), true);
  assert.throws(() => assertKnownNonWriterService(properties.Id, { ...properties, ExecStartPost: "/bin/sh" }), /Unexpected/);
  assert.throws(() => assertKnownNonWriterService(properties.Id, { ...properties, rulesSha256: "wrong" }), /reviewed firewall/);
});

test("production public catalogue smoke counts one product per Woo product, matching the grouped storefront", async () => {
  const { PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL } = await import("./production-release.mjs");
  assert.match(PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL, /GROUP BY ci\.woo_product_id/);
  assert.match(PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL, /woo_variation_id IS NULL AND NOT published/);
  assert.match(PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL, /is_available=true AND published/);
});


test("isolated database restore waits for final TCP SQL readiness, never temporary socket",()=>{
  const calls=[];
  let waits=0;
  assert.equal(waitForIsolatedRecoveryPostgres("recovery-test",{
    attempts:3,
    sleep:()=>{waits++},
    spawn:(command,args,options)=>{
      calls.push({command,args,options});
      return calls.length < 3 ? {status:1,stdout:""} : {status:0,stdout:"1\n"};
    },
  }),true);
  assert.equal(waits,2);
  assert.equal(calls.length,3);
  for(const {command,args,options} of calls){
    assert.equal(command,"docker");
    assert.deepEqual(args.slice(0,7),["exec","recovery-test","psql","-h","127.0.0.1","-U","postgres"]);
    assert.equal(args.at(-1),"SELECT 1");
    assert.equal(options.timeout,5000);
  }
  assert.throws(()=>waitForIsolatedRecoveryPostgres("recovery-test",{
    attempts:2,sleep:()=>{},spawn:()=>({status:0,stdout:"temporary-server"})
  }),/final TCP listener did not become ready/);
});


test("reviewed checkout payment release permits only complete no-migration lineage",()=>{
  assert.equal(assertNoPaymentReleaseMigration("applied"),true);
  for (const unexpected of ["pending","unknown",undefined])
    assert.throws(()=>assertNoPaymentReleaseMigration(unexpected),/exact 74-row ledger; no migrations permitted/);
});

test("payment rollback and forward runtime preserve exact active CSR channels and Tuya identity",()=>{
  const keys=createECDH("prime256v1");keys.generateKeys();
  const env={...syntheticSmsConfig, PUSH_ENABLED:"true",
    VAPID_PUBLIC_KEY:keys.getPublicKey().toString("base64url"),
    VAPID_PRIVATE_KEY:Buffer.from(keys.getPrivateKey().toString("hex").padStart(64,"0"),"hex").toString("base64url"),
    VAPID_SUBJECT:"mailto:support@myorder.fun", TUYA_TENANT_ID:"10", TUYA_CLIENT_ID:"test",TUYA_CLIENT_SECRET:"test",
    TUYA_API_BASE_URL:"https://openapi.tuyaus.com/",TUYA_DEVICE_ID:"synthetic-device"};
  assert.equal(assertPaymentReleaseNotificationContinuity(env,structuredClone(env)),true);
  assert.throws(()=>assertPaymentReleaseNotificationContinuity({...env,SMS_ENABLED:"false"},env),/requires active CSR/);
  assert.throws(()=>assertPaymentReleaseNotificationContinuity(env,{...env,TUYA_DEVICE_ID:"other"}),/notification configuration differs/);
  assert.throws(()=>assertPaymentReleaseNotificationContinuity(env,{...env,TWILIO_AUTH_TOKEN:"c".repeat(32)}),/notification configuration differs/);
});

test("downgrade guard checks exact source and refuses missing/tampered/symlink scripts",()=>{
  const root=path.resolve(".");
  const source=loadDigitalCheckoutDowngradeGuard(root);
  assert.equal(createHash("sha256").update(source).digest("hex"),DIGITAL_CHECKOUT_DOWNGRADE_GUARD_SHA256);
  const temp=mkdtempSync(path.join(tmpdir(),"reviewed-downgrade-"));
  try {
    mkdirSync(path.join(temp,"scripts/release"),{recursive:true});
    const filename=path.join(temp,"scripts/release/assert-digital-checkout-downgrade-safe.sql");
    assert.throws(()=>loadDigitalCheckoutDowngradeGuard(temp));
    writeFileSync(filename,"SELECT 1;");
    assert.throws(()=>loadDigitalCheckoutDowngradeGuard(temp),/checksum mismatch/);
    rmSync(filename);symlinkSync(path.join(root,"scripts/release/assert-digital-checkout-downgrade-safe.sql"),filename);
    assert.throws(()=>loadDigitalCheckoutDowngradeGuard(temp),/symlink/);
  } finally {rmSync(temp,{recursive:true,force:true});}
});

test("downgrade executes only after writer quiescence, exact SQL, and fails closed without raw rows",()=>{
  const compose={args:["compose","--project-name","deploy"],releaseRoot:path.resolve("."),
    config:{services:{db:{environment:{POSTGRES_USER:"alavont_user"}}}}};
  const baseline=new Map();
  const calls=[];
  const verifyInventory=actual=>{assert.equal(actual,compose);calls.push("inventory");return baseline;};
  const verifyStopped=(actual,inventory)=>{assert.equal(actual,compose);assert.equal(inventory,baseline);calls.push("stopped");};
  const spawn=(command,args,options)=>{
    assert.equal(command,"docker");
    assert.deepEqual(args,["compose","--project-name","deploy","exec","-T","db","psql","-X","-v","ON_ERROR_STOP=1","-U","alavont_user","-d","alavont","-f","-"]);
    assert.equal(createHash("sha256").update(options.input).digest("hex"),DIGITAL_CHECKOUT_DOWNGRADE_GUARD_SHA256);
    assert.equal(options.timeout,30000);calls.push("guard");return {status:0};
  };
  assert.equal(verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{verifyInventory,verifyStopped,spawn}),true);
  assert.deepEqual(calls,["inventory","stopped","guard"]);
  assert.throws(()=>verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{verifyInventory:()=>new Map([["unknown",{}]]),verifyStopped:()=>assert.fail("changed inventory"),spawn:()=>assert.fail("changed inventory")}),/inventory changed/);
  assert.throws(()=>verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{
    verifyInventory,verifyStopped:()=>{throw Error("client connections remain")},spawn:()=>assert.fail("SQL before writer stop")
  }),/client connections remain/);
  assert.throws(()=>verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{verifyInventory,verifyStopped,spawn:()=>({status:1,stderr:"DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED: 2 unresolved reviewed attempts; 1 unresolved credit holds; PRIVATE-ROW"})}),error=>error.message.includes("unresolved reviewed attempts or credit holds")&&!error.message.includes("PRIVATE-ROW"));
  assert.throws(()=>verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{verifyInventory,verifyStopped,spawn:()=>({status:1,stderr:"PRIVATE-ROW"})}),error=>error.message.includes("could not be verified")&&!error.message.includes("PRIVATE-ROW"));
  assert.throws(()=>verifyDigitalCheckoutDowngradeBeforeRestart(compose,baseline,{verifyInventory,verifyStopped,spawn:()=>({status:null,error:Error("timeout")})}),/could not be verified/);
});


test("integrated release validates exact 74/76, 75/76, 76/76 and both new migration hashes",()=>{
  const support="0097_zappy_support_chat",csr="0098_csr_claim_alerts",campaign="0099_zappy_scheduled_campaigns";
  const [handoff,knowledge]=integratedMigrationPlan(74).map(([migration])=>migration);
  const suffix=[...APPLIED_PRODUCTION_MIGRATIONS,support,csr,campaign];
  const base=[...Array.from({length:74-suffix.length},(_,i)=>`predecessor_${i}`),...suffix];
  const format=(applied,pending,counts)=>[
    ...applied.map(tag=>`[migration-ledger] APPLIED ${tag.tag??tag} sha256=${tag.sha256??"fixture"}`),
    ...pending.map(tag=>`[migration-ledger] PENDING ${tag.tag} sha256=${tag.sha256}`),
    `[migration-ledger] recognized lineage preserved: ${counts}`,
  ].join("\n");
  const classify=output=>classifyMigrationLineage(output,{integratedRelease:true});
  assert.equal(classify(format(base,[handoff,knowledge],"74/76")),"pending");
  assert.equal(classify(format([...base,handoff],[knowledge],"75/76")),"pending");
  assert.equal(classify(format([...base,handoff,knowledge],[],"76/76")),"applied");
  assert.deepEqual(integratedMigrationPlan(75).map(([migration])=>migration.tag),[knowledge.tag]);
  assert.deepEqual(integratedMigrationPlan(76),[]);
  assert.throws(()=>integratedMigrationPlan(73),/Unknown integrated/);
  for(const invalid of [
    format(base,[knowledge,handoff],"74/76"),format(base,[knowledge],"74/76"),
    format([...base,knowledge],[handoff],"75/76"),format([...base,handoff],[],"75/76"),
    format(base,[{...handoff,sha256:"wrong"},knowledge],"74/76"),
    format([...base,{...handoff,sha256:"wrong"},knowledge],[],"76/76"),
    format(base.slice(1),[handoff,knowledge],"74/76"),
    format([...base,"unknown"],[handoff,knowledge],"74/76"),
    format(base,[handoff,knowledge],"74/76")+"\n[migration-ledger] recognized lineage preserved: 76/76",
    format(base,[handoff,knowledge],"74/75")
  ]) assert.throws(()=>classify(invalid),/reviewed exact 74\/76/);
});

test("integrated physical guards require ordered escalation and knowledge boundaries",()=>{
  assert.match(integratedMigrationSchemaSql(74),/support_escalation_jobs'\) IS NULL/);
  assert.match(integratedMigrationSchemaSql(75),/support_escalation_jobs_once/);
  assert.match(integratedMigrationSchemaSql(75),/zappy_knowledge_revisions'\) IS NULL/);
  assert.match(integratedMigrationSchemaSql(76),/PRIMARY KEY \(tenant_id, entry_id, version\)/);
  assert.throws(()=>integratedMigrationSchemaSql(73),/Unknown integrated/);
  assert.throws(()=>integratedMigrationSchemaSql(77),/Unknown integrated/);
  assert.match(releaseRepresentativeCountsSql(74),/customer_credit_ledger/);
  assert.doesNotMatch(releaseRepresentativeCountsSql(74),/support_escalation_jobs/);
  assert.match(releaseRepresentativeCountsSql(75),/support_escalation_jobs/);
  assert.doesNotMatch(releaseRepresentativeCountsSql(75),/zappy_knowledge_revisions/);
  assert.match(releaseRepresentativeCountsSql(76),/zappy_knowledge_revisions/);
});

test("integrated failure recovery only restarts exact original compatible writer",()=>{
  const base={apiStopAttempted:true,migrationStarted:false,replacementStarted:false,priorIsBaseline:true,priorIsApproved:false,migrationBoundaryRows:74};
  assert.equal(integratedRollbackDisposition(base),"restore-original-baseline");
  for(const changes of [{migrationStarted:true},{replacementStarted:true},{migrationBoundaryRows:75},{migrationBoundaryRows:76},{priorIsBaseline:false},{priorIsApproved:true}])
    assert.equal(integratedRollbackDisposition({...base,...changes}),"forward-only");
  const approved={...base,priorIsBaseline:false,priorIsApproved:true,migrationBoundaryRows:76};
  assert.equal(integratedRollbackDisposition(approved),"restore-exact-approved");
  assert.equal(integratedRollbackDisposition({...approved,migrationBoundaryRows:75}),"forward-only");
  assert.equal(integratedRollbackDisposition({...approved,replacementStarted:true}),"forward-only");
});


test("FAQ-only release explicit immutable disabled mode forbids accidental private AI and TLS bypass",()=>{
  assert.equal(APPROVED_ZAPPY_AI_MODE,"private");
  assert.equal(assertZappyAiExplicitlyDisabled({OPENAI_API_KEY:"synthetic-unrelated-key"}),true);
  for(const field of ["ZAPPY_AI_BASE_URL","ZAPPY_AI_MODEL","ZAPPY_AI_API_KEY"])
    assert.throws(()=>assertZappyAiExplicitlyDisabled({[field]:"present"}),/Original runtime must remain Zappy AI disabled/);
  assert.throws(()=>assertZappyAiExplicitlyDisabled({NODE_TLS_REJECT_UNAUTHORIZED:"0"}),/insecure TLS/);
});

test("reviewed checkout release enables the legacy-writer downgrade guard", () => {
  assert.equal(APPROVED_REVIEWED_CHECKOUT_WRITER, true);
});


const privateZappyConfig=()=>({services:{api:{
  environment:{ZAPPY_AI_BASE_URL:ZAPPY_PRIVATE_BASE,ZAPPY_AI_MODEL:ZAPPY_PRIVATE_MODEL,ZAPPY_AI_API_KEY:"synthetic-token-value-only",NODE_EXTRA_CA_CERTS:ZAPPY_CA_CONTAINER},
  volumes:[{type:"bind",source:ZAPPY_CA_HOST,target:ZAPPY_CA_CONTAINER,read_only:true,bind:{create_host_path:false}}]
}}});

test("private Zappy mode requires exact gateway/model/token/read-only cert mount and forbids TLS bypass",()=>{
  const config=privateZappyConfig();
  assert.equal(assertZappyPrivateComposeConfig(config),true);
  const env=config.services.api.environment;
  for(const update of [{ZAPPY_AI_BASE_URL:"https://api.openai.com/v1"},{ZAPPY_AI_BASE_URL:"http://100.106.162.47:9443/v1"},
      {ZAPPY_AI_MODEL:"other-model"},{ZAPPY_AI_API_KEY:""},{NODE_EXTRA_CA_CERTS:"/wrong/cert"},{NODE_TLS_REJECT_UNAUTHORIZED:"0"}])
    assert.throws(()=>assertZappyPrivateEnvironment({...env,...update}),/private Zappy configuration/);
  for(const update of [{read_only:false},{source:"/wrong/cert"},{bind:{create_host_path:true}}]){
    const changed=privateZappyConfig();Object.assign(changed.services.api.volumes[0],update);
    assert.throws(()=>assertZappyPrivateComposeConfig(changed),/CA bind/);
  }
});

test("private gateway readiness refuses anonymous access, missing model, bad TLS and exposes no credentials",async()=>{
  const config=privateZappyConfig(); const invocations=[];
  const readCa=()=>Buffer.from("synthetic certificate");
  const successful=async(ca,key)=>{invocations.push(key===undefined?"anonymous":"authenticated"); return key===undefined?{status:401}:{status:200,body:{data:[{id:ZAPPY_PRIVATE_MODEL}]}}};
  assert.equal(await verifyZappyPrivateGateway(config,{readCa,probe:successful}),true);
  assert.deepEqual(invocations,["anonymous","authenticated"]);
  for(const probe of [async()=>({status:200}),async(ca,key)=>key===undefined?{status:401}:{status:200,body:{data:[]}},async()=>{throw Error("PRIVATE-TOKEN");}])
    await assert.rejects(verifyZappyPrivateGateway(config,{readCa,probe}),err=>err.message.includes("readiness was not verified")&&!err.message.includes("PRIVATE-TOKEN"));
});

test("exact candidate container checks its own private TLS/auth/model without printing token or requests",()=>{
  const compose={args:["compose","--project-name","deploy"]};
  assert.equal(verifyZappyPrivateRuntime(compose,{spawn:(command,args,options)=>{
    assert.equal(command,"docker");assert.deepEqual(args.slice(0,8),["compose","--project-name","deploy","exec","-T","api","node","-e"]);
    assert.match(args[8],/ZAPPY_AI_API_KEY/);assert.match(args[8],/\/models/);assert.doesNotMatch(args[8],/chat\/completions/);
    assert.equal(options.timeout,15000);return {status:0};
  }}),true);
  assert.throws(()=>verifyZappyPrivateRuntime(compose,{spawn:()=>({status:1,stderr:"PRIVATE-TOKEN"})}),err=>err.message.includes("not verified")&&!err.message.includes("PRIVATE-TOKEN"));
});


test("private CA pin probes require a fresh TLS handshake for both anonymous and authenticated requests",async()=>{
  const calls=[];
  const ca=Buffer.from("synthetic cert");
  function request(url,opts,callback){
    calls.push({url,opts});
    const req=new EventEmitter();req.setTimeout=()=>{};req.destroy=()=>{};
    req.end=()=>{
      const res=new EventEmitter();res.statusCode=opts.headers.Authorization?200:401;
      res.socket={authorized:true,getPeerCertificate:()=>({fingerprint256:ZAPPY_CA_FINGERPRINT})};
      res.destroy=()=>{};callback(res);
      res.emit("data",Buffer.from(JSON.stringify({data:[{id:ZAPPY_PRIVATE_MODEL}]})));
      res.emit("end");
    };return req;
  }
  assert.equal((await requestZappyModels(ca,undefined,request)).status,401);
  assert.equal((await requestZappyModels(ca,"synthetic-token-value-only",request)).status,200);
  for(const {url,opts} of calls){
    assert.equal(url,ZAPPY_PRIVATE_BASE+"/models");assert.equal(opts.agent,false);
    assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.ca,ca);
  }
});


test("admin private release only allows complete existing migration 76 without new migration",()=>{
  assert.equal(assertNoMigrationPrivateAdminRelease({rows:76,state:"applied"}),true);
  for(const boundary of [{rows:74,state:"pending"},{rows:75,state:"pending"},{rows:76,state:"pending"},{rows:77,state:"applied"},undefined])
    assert.throws(()=>assertNoMigrationPrivateAdminRelease(boundary),/already-applied 76-row lineage; no migrations permitted/);
  const base={apiStopAttempted:true,migrationStarted:false,replacementStarted:false,migrationBoundaryRows:76,priorIsBaseline:true,priorIsApproved:false};
  assert.equal(noMigrationPrivateRollbackDisposition(base),"restore-original-baseline");
  assert.equal(noMigrationPrivateRollbackDisposition({...base,priorIsBaseline:false,priorIsApproved:true}),"restore-exact-approved");
  for(const update of [{migrationBoundaryRows:74},{migrationBoundaryRows:75},{migrationStarted:true},{replacementStarted:true},{priorIsBaseline:false}])
    assert.equal(noMigrationPrivateRollbackDisposition({...base,...update}),"forward-only");
});

test("admin cleanup preserves active private AI identity, CA mount and both CSR channels",()=>{
  const keys=createECDH("prime256v1");keys.generateKeys();
  const env={...privateZappyConfig().services.api.environment,...syntheticSmsConfig,PUSH_ENABLED:"true",
    VAPID_PUBLIC_KEY:keys.getPublicKey().toString("base64url"),
    VAPID_PRIVATE_KEY:Buffer.from(keys.getPrivateKey().toString("hex").padStart(64,"0"),"hex").toString("base64url"),
    VAPID_SUBJECT:"mailto:support@myorder.fun"};
  const mounts=[{Type:"bind",Source:ZAPPY_CA_HOST,Destination:ZAPPY_CA_CONTAINER,RW:false}];
  assert.equal(assertActivePrivateRuntimeContinuity(env,{...env},mounts),true);
  assert.throws(()=>assertActivePrivateRuntimeContinuity(env,{...env,ZAPPY_AI_API_KEY:"different-synthetic-token"},mounts),/configuration changed/);
  assert.throws(()=>assertActivePrivateRuntimeContinuity(env,env,[{...mounts[0],RW:true}]),/CA mount mismatch/);
  assert.throws(()=>assertActivePrivateRuntimeContinuity(env,{...env,SMS_ENABLED:"false"},mounts),/requires active CSR/);
});

test("customer alerts validate exact 76/77 or 77/77 without omitted or wrong migration hashes",()=>{
  const [handoff,knowledge]=integratedMigrationPlan(74).map(([m])=>m);
  const [alert]=customerAlertMigrationPlan(76).map(([m])=>m);
  const suffix=[...APPLIED_PRODUCTION_MIGRATIONS,"0097_zappy_support_chat","0098_csr_claim_alerts","0099_zappy_scheduled_campaigns",handoff,knowledge];
  const base=[...Array.from({length:76-suffix.length},(_,i)=>"predecessor_"+i),...suffix];
  const format=(applied,pending,counts)=>[...applied.map(x=>"[migration-ledger] APPLIED "+(x.tag??x)+" sha256="+(x.sha256??"fixture")),
    ...pending.map(x=>"[migration-ledger] PENDING "+x.tag+" sha256="+x.sha256),
    "[migration-ledger] recognized lineage preserved: "+counts].join("\n");
  assert.deepEqual(classifyCustomerAlertLineage(format(base,[alert],"76/77")),{rows:76,state:"pending"});
  assert.deepEqual(classifyCustomerAlertLineage(format([...base,alert],[],"77/77")),{rows:77,state:"applied"});
  assert.deepEqual(customerAlertMigrationPlan(77),[]);
  assert.throws(()=>customerAlertMigrationPlan(75),/Unknown customer alert/);
  for(const invalid of [
    format(base,[],"76/77"),format(base,[{...alert,sha256:"wrong"}],"76/77"),
    format([...base,{...alert,sha256:"wrong"}],[],"77/77"),format(base,[alert],"76/76"),
    format(base.slice(1),[alert],"76/77"),format([...base,alert],[alert],"77/77"),
    format(base,[alert],"76/77")+"\n[migration-ledger] recognized lineage preserved: 77/77",
  ]) assert.throws(()=>classifyCustomerAlertLineage(invalid),/exact 76\/77 or 77\/77/);
});
test("payment hotfix permits exact same-schema rollback only before replacement",()=>{
  const baseline={apiStopAttempted:true,migrationStarted:false,replacementStarted:false,migrationBoundaryRows:77,priorIsBaseline:true,priorIsApproved:false};
  assert.equal(customerAlertRollbackDisposition(baseline),"restore-original-baseline");
  assert.equal(customerAlertRollbackDisposition({...baseline,priorIsBaseline:false,priorIsApproved:true}),"restore-exact-approved");
  for(const change of [{migrationStarted:true},{replacementStarted:true},{migrationBoundaryRows:76},{priorIsBaseline:false},{priorIsApproved:true},{apiStopAttempted:false}])
    assert.equal(customerAlertRollbackDisposition({...baseline,...change}),"forward-only");
  assert.match(customerAlertSchemaSql(76),/customer_order_alert_jobs'\) IS NULL/);
  assert.match(customerAlertSchemaSql(77),/encode\(sha256/);
  assert.match(customerAlertSchemaSql(77),/tgenabled='O'/);
  assert.match(releaseRepresentativeCountsSql(76),/count\(\*\) FROM notifications/);
  assert.match(releaseRepresentativeCountsSql(77),/count\(\*\) FROM customer_order_alert_jobs/);
});
