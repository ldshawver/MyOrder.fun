import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  historicalStaging0047,
  historicalStaging0058,
  historicalStagingInventory,
  historicalStagingScreenPrivacy,
  validateAppliedLineage,
} from "./migration-lineage.js";

const root = resolve(import.meta.dirname, "..", "drizzle");
const local = JSON.parse(readFileSync(resolve(root, "meta/_journal.json"), "utf8")).entries
  .map((entry: { idx: number; tag: string; when: number }) => ({
    ...entry,
    hash: createHash("sha256").update(readFileSync(resolve(root, `${entry.tag}.sql`))).digest("hex"),
  }));
const staging = [
  ...local.slice(0, 24).map((entry: { hash: string; when: number }) => ({ hash: entry.hash, created_at: String(entry.when) })),
  { hash: historicalStaging0047.historicalHash, created_at: String(historicalStaging0047.historicalWhen) },
  ...local.slice(27, 39).map((entry: { hash: string; when: number }) => ({ hash: entry.hash, created_at: String(entry.when) })),
  ...historicalStagingInventory.rows.map((entry) => ({ hash: entry.hash, created_at: String(entry.when) })),
].map((entry, index) => ({ id: index + 1, ...entry }));
staging[33] = { ...staging[33], hash: historicalStaging0058.hash };

test("production 0067 boundary leaves 0068 and later journal history pending", () => {
  const boundaryIndex = local.findIndex((entry: { tag: string }) => entry.tag === "0067_print_routes_document_types");
  const deferredIndex = local.findIndex((entry: { tag: string }) => entry.tag === "0068_print_jobs_document_job_types");
  assert.equal(boundaryIndex, 41);
  assert.equal(deferredIndex, boundaryIndex + 1);
  assert.equal(local.slice(0, deferredIndex).length, 42);
  assert.equal(local[deferredIndex].tag, "0068_print_jobs_document_job_types");
  assert.ok(local.length > deferredIndex + 1, "later migration journal entries remain present");
});

test("exact historical staging lineage and ordered forward continuation", () => {
  const verified = validateAppliedLineage(local, staging);
  assert.equal(verified.historicalStagingInventoryRecognized, true);
  assert.deepEqual([39, 40, 41, 42, 46, 47, 48, 49, 50].filter((index) => !verified.appliedJournalIndices.has(index)), [39, 40, 41, 42, 46, 47, 48, 49, 50]);
  const continued = [...staging];
  for (const index of historicalStagingInventory.forwardIndices) {
    continued.push({ id: continued.length + 1, hash: local[index].hash, created_at: String(local[index].when) });
    assert.equal(validateAppliedLineage(local, continued).historicalStagingInventoryRecognized, true);
  }
  assert.equal(validateAppliedLineage(local, continued).appliedJournalIndices.size, local.length);
});

test("recognizes only the verified legacy screen-privacy row and leaves durable quotes pending", () => {
  const beforePrivacy = [
    ...staging,
    ...historicalStagingInventory.forwardIndices.slice(0, 16).map((index, offset) => ({
      id: staging.length + offset + 1,
      hash: local[index].hash,
      created_at: String(local[index].when),
    })),
  ];
  assert.equal(beforePrivacy.length, historicalStagingScreenPrivacy.appliedPosition);
  const applied = [...beforePrivacy, {
    id: historicalStagingScreenPrivacy.appliedPosition + 1,
    hash: historicalStagingScreenPrivacy.hash,
    created_at: String(historicalStagingScreenPrivacy.when),
  }];
  const verified = validateAppliedLineage(local, applied);
  assert.equal(verified.historicalStagingScreenPrivacyRecognized, true);
  assert.equal(verified.appliedJournalIndices.has(historicalStagingScreenPrivacy.firstPendingJournalIndex), false);
  assert.equal(local[historicalStagingScreenPrivacy.firstPendingJournalIndex].tag, "0084_durable_checkout_quotes");
  assert.throws(() => validateAppliedLineage(local, [...beforePrivacy, { ...applied.at(-1)!, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...beforePrivacy, { ...applied.at(-1)!, created_at: String(historicalStagingScreenPrivacy.when + 1) }]));
  const canonical = [...beforePrivacy, { id: historicalStagingScreenPrivacy.appliedPosition + 1, hash: local[58].hash, created_at: String(local[58].when) }];
  assert.equal(validateAppliedLineage(local, canonical).historicalStagingScreenPrivacyRecognized, false);
});

test("unknown, missing, reordered and fabricated historical rows fail", () => {
  const changed = staging.map((row) => ({ ...row }));
  changed[37].hash = "0".repeat(64);
  assert.throws(() => validateAppliedLineage(local, changed));
  const missing = staging.filter((_, index) => index !== 38);
  assert.throws(() => validateAppliedLineage(local, missing));
  const reordered = staging.map((row) => ({ ...row }));
  [reordered[37], reordered[38]] = [reordered[38], reordered[37]];
  assert.throws(() => validateAppliedLineage(local, reordered));
  assert.throws(() => validateAppliedLineage(local, [...staging, { id: 41, hash: "0".repeat(64), created_at: "0" }]));
  const changedCanonical = local.map((entry: { hash: string }) => ({ ...entry }));
  changedCanonical[43].hash = "0".repeat(64);
  assert.throws(() => validateAppliedLineage(changedCanonical, staging));
  const fabricatedId = staging.map((row) => ({ ...row }));
  fabricatedId[37].id = 999;
  assert.throws(() => validateAppliedLineage(local, fabricatedId));
});

test("49-row staging permits only the ordered 0077 through 0102 continuation", () => {
  const before = [...staging];
  for (const index of [39, 40, 41, 42, 46, 47, 48, 49, 50]) {
    before.push({ id: before.length + 1, hash: local[index].hash, created_at: String(local[index].when) });
  }
  assert.equal(before.length, 49);
  const verified = validateAppliedLineage(local, before);
  const pending = local.map((_: unknown, index: number) => index)
    .filter((index: number) => !verified.appliedJournalIndices.has(index));
  assert.deepEqual(pending, [51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.equal(local[51].tag, "0077_catalogue_inventory_reconciliation");
  assert.equal(local[52].tag, "0078_inventory_history_baseline_repair");
  assert.equal(local[53].tag, "0079_verified_zero_opening_counts");
  assert.equal(local[54].tag, "0080_csr_delivery_closeout_accounting");
  assert.equal(local[55].tag, "0081_csr_inventory_accountability");
  assert.equal(local[56].tag, "0082_location_pickup_scheduling");
  assert.equal(local[57].tag, "0083_uber_quote_authoritative_settings");
  assert.equal(local[58].tag, "0084_durable_checkout_quotes");
  assert.equal(local[59].tag, "0085_order_fulfillment_groups");
  assert.equal(local[60].tag, "0086_carrier_quotes");
  assert.equal(local[61].tag, "0087_cj_fulfillment_events");
  assert.equal(local[63].tag, "0089_holiday_decorations");
  assert.equal(local[64].tag, "0090_staff_active_sessions");
  assert.equal(local[65].tag, "0091_customer_amounts_owed");
  assert.equal(local[66].tag, "0092_shift_inventory_override_codes");
  assert.equal(local[67].tag, "0093_crawler_visibility_policies");
  assert.equal(local[68].tag, "0094_payment_review_inventory_recovery");
  assert.equal(local[69].tag, "0095_digital_checkout_attempts");
  assert.equal(local[70].tag, "0096_digital_checkout_attempt_inventory_snapshots");
  assert.equal(local[71].tag, "0097_zappy_support_chat");
  assert.equal(local[72].tag, "0098_csr_claim_alerts");
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(before.length - 40), pending);

  const reconciliation = { id: 50, hash: local[51].hash, created_at: String(local[51].when) };
  const afterReconciliation = [...before, reconciliation];
  assert.equal(afterReconciliation.length, 50);
  const reconciliationVerified = validateAppliedLineage(local, afterReconciliation);
  assert.deepEqual(
    local.map((_: unknown, index: number) => index)
      .filter((index: number) => !reconciliationVerified.appliedJournalIndices.has(index)),
    [52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76],
  );
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterReconciliation.length - 40), [52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const repair = { id: 51, hash: local[52].hash, created_at: String(local[52].when) };
  const afterRepair = [...afterReconciliation, repair];
  assert.equal(afterRepair.length, 51);
  assert.deepEqual(
    local.map((_: unknown, index: number) => index)
      .filter((index: number) => !validateAppliedLineage(local, afterRepair).appliedJournalIndices.has(index)),
    [53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76],
  );
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterRepair.length - 40), [53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const zeroOpening = { id: 52, hash: local[53].hash, created_at: String(local[53].when) };
  const afterZeroOpening = [...afterRepair, zeroOpening];
  assert.deepEqual(local.map((_: unknown, index: number) => index).filter((index: number) => !validateAppliedLineage(local, afterZeroOpening).appliedJournalIndices.has(index)), [54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterZeroOpening.length - 40), [54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const accounting = { id: 53, hash: local[54].hash, created_at: String(local[54].when) };
  const afterAccounting = [...afterZeroOpening, accounting];
  assert.deepEqual(local.map((_: unknown, index: number) => index).filter((index: number) => !validateAppliedLineage(local, afterAccounting).appliedJournalIndices.has(index)), [55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterAccounting.length - 40), [55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const accountability = { id: 54, hash: local[55].hash, created_at: String(local[55].when) };
  const afterAccountability = [...afterAccounting, accountability];
  assert.deepEqual(local.map((_: unknown, index: number) => index).filter((index: number) => !validateAppliedLineage(local, afterAccountability).appliedJournalIndices.has(index)), [56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterAccountability.length - 40), [56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const pickupScheduling = { id: 55, hash: local[56].hash, created_at: String(local[56].when) };
  const afterPickupScheduling = [...afterAccountability, pickupScheduling];
  assert.deepEqual(local.map((_: unknown, index: number) => index).filter((index: number) => !validateAppliedLineage(local, afterPickupScheduling).appliedJournalIndices.has(index)), [57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterPickupScheduling.length - 40), [57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const uberQuoteSettings = { id: 56, hash: local[57].hash, created_at: String(local[57].when) };
  const afterUberQuoteSettings = [...afterPickupScheduling, uberQuoteSettings];
  assert.deepEqual(local.map((_: unknown, index: number) => index).filter((index: number) => !validateAppliedLineage(local, afterUberQuoteSettings).appliedJournalIndices.has(index)), [58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterUberQuoteSettings.length - 40), [58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);

  const durableQuotes = { id: 57, hash: local[58].hash, created_at: String(local[58].when) };
  const fulfillmentGroups = { id: 58, hash: local[59].hash, created_at: String(local[59].when) };
  const carrierQuotes = { id: 59, hash: local[60].hash, created_at: String(local[60].when) };
  const cjEvents = { id: 60, hash: local[61].hash, created_at: String(local[61].when) };
  const closures = { id: 61, hash: local[62].hash, created_at: String(local[62].when) };
  const decorations = { id: 62, hash: local[63].hash, created_at: String(local[63].when) };
  const staffSessions = { id: 63, hash: local[64].hash, created_at: String(local[64].when) };
  const afterDecorations = [...afterUberQuoteSettings, durableQuotes, fulfillmentGroups, carrierQuotes, cjEvents, closures, decorations];
  assert.equal(validateAppliedLineage(local, afterDecorations).appliedJournalIndices.has(64), false);
  assert.throws(() => validateAppliedLineage(local, [...afterDecorations, { ...staffSessions, hash: "0".repeat(64) }]));
  const afterStaffSessions = [...afterDecorations, staffSessions];
  assert.equal(validateAppliedLineage(local, afterStaffSessions).appliedJournalIndices.size, local.length - 12);
  const customerDebt = { id: afterStaffSessions.length + 1, hash: local[65].hash, created_at: String(local[65].when) };
  const afterCurrent = [...afterStaffSessions, customerDebt];
  assert.equal(validateAppliedLineage(local, afterCurrent).appliedJournalIndices.size, local.length - 11);
  const shiftInventoryOverrideCodes = { id: afterCurrent.length + 1, hash: local[66].hash, created_at: String(local[66].when) };
  const afterLatest = [...afterCurrent, shiftInventoryOverrideCodes];
  assert.equal(validateAppliedLineage(local, afterLatest).appliedJournalIndices.size, local.length - 10);
  const crawlerVisibility = { id: afterLatest.length + 1, hash: local[67].hash, created_at: String(local[67].when) };
  const afterCrawlerVisibility = [...afterLatest, crawlerVisibility];
  assert.equal(validateAppliedLineage(local, afterCrawlerVisibility).appliedJournalIndices.size, local.length - 9);
  assert.deepEqual(historicalStagingInventory.forwardIndices.slice(afterCrawlerVisibility.length - 40), [68, 69, 70, 71, 72, 73, 74, 75, 76]);
  const recovery = { id: afterCrawlerVisibility.length + 1, hash: local[68].hash, created_at: String(local[68].when) };
  const afterRecovery = [...afterCrawlerVisibility, recovery];
  assert.equal(validateAppliedLineage(local, afterRecovery).appliedJournalIndices.size, local.length - 8);
  const attempts = { id: afterRecovery.length + 1, hash: local[69].hash, created_at: String(local[69].when) };
  const afterAttempts = [...afterRecovery, attempts];
  assert.equal(validateAppliedLineage(local, afterAttempts).appliedJournalIndices.size, local.length - 7);
  const snapshots = { id: afterAttempts.length + 1, hash: local[70].hash, created_at: String(local[70].when) };
  const afterSnapshots = [...afterAttempts, snapshots];
  const beforeChat = validateAppliedLineage(local, afterSnapshots);
  assert.equal(beforeChat.appliedJournalIndices.size, local.length - 6);
  assert.equal(beforeChat.appliedJournalIndices.has(71), false);
  const chat = { id: afterSnapshots.length + 1, hash: local[71].hash, created_at: String(local[71].when) };
  const afterChat = [...afterSnapshots, chat];
  assert.equal(validateAppliedLineage(local, afterChat).appliedJournalIndices.size, local.length - 5);
  const claimAlerts = { id: afterChat.length + 1, hash: local[72].hash, created_at: String(local[72].when) };
  const afterClaimAlerts = [...afterChat, claimAlerts];
  assert.equal(validateAppliedLineage(local, afterClaimAlerts).appliedJournalIndices.size, local.length - 4);
  assert.equal(local[73].tag, "0099_zappy_scheduled_campaigns");
  const campaigns = { id: afterClaimAlerts.length + 1, hash: local[73].hash, created_at: String(local[73].when) };
  const afterCampaigns = [...afterClaimAlerts, campaigns];
  assert.equal(validateAppliedLineage(local, afterCampaigns).appliedJournalIndices.size, local.length - 3);
  assert.equal(local[74].tag, "0100_zappy_adi_csr_handoff");
  const handoff = { id: afterCampaigns.length + 1, hash: local[74].hash, created_at: String(local[74].when) };
  const afterHandoff = [...afterCampaigns, handoff];
  assert.equal(validateAppliedLineage(local, afterHandoff).appliedJournalIndices.size, local.length - 2);
  assert.equal(local[75].tag, "0101_zappy_tenant_knowledge");
  const knowledge = { id: afterHandoff.length + 1, hash: local[75].hash, created_at: String(local[75].when) };
  const afterKnowledge=[...afterHandoff,knowledge];
  assert.equal(validateAppliedLineage(local, afterKnowledge).appliedJournalIndices.size,local.length-1);
  assert.equal(local[76].tag,"0102_customer_order_credit_alerts");
  const customerAlerts={id:afterKnowledge.length+1,hash:local[76].hash,created_at:String(local[76].when)};
  assert.equal(validateAppliedLineage(local,[...afterKnowledge,customerAlerts]).appliedJournalIndices.size,local.length);
  assert.throws(()=>validateAppliedLineage(local,[...afterHandoff,customerAlerts]));
  assert.throws(()=>validateAppliedLineage(local,[...afterKnowledge,{...customerAlerts,hash:"0".repeat(64)}]));
  assert.throws(() => validateAppliedLineage(local, [...afterCampaigns, knowledge]));
  assert.throws(() => validateAppliedLineage(local, [...afterClaimAlerts, handoff]));
  assert.throws(() => validateAppliedLineage(local, [...afterCampaigns, { ...handoff, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterCampaigns, { ...handoff, created_at: String(local[74].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterChat, campaigns]));
  assert.throws(() => validateAppliedLineage(local, [...afterSnapshots, claimAlerts]));
  assert.throws(() => validateAppliedLineage(local, [...afterChat, { ...claimAlerts, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterSnapshots, { ...chat, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterSnapshots, { ...chat, created_at: String(local[71].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterAttempts, chat]));

  assert.throws(() => validateAppliedLineage(local, [...before, { ...reconciliation, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...before, { ...reconciliation, created_at: String(local[51].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...before.slice(0, -1), reconciliation]));
  assert.throws(() => validateAppliedLineage(local, [...afterReconciliation, { ...repair, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterReconciliation, { ...repair, created_at: String(local[52].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterReconciliation.slice(0, -1), repair]));
  assert.throws(() => validateAppliedLineage(local, [...afterRepair, { ...repair, id: 52 }]));
  assert.throws(() => validateAppliedLineage(local, [...afterRepair, { ...zeroOpening, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterRepair, { ...zeroOpening, created_at: String(local[53].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterRepair.slice(0, -1), zeroOpening]));
  assert.throws(() => validateAppliedLineage(local, [...afterZeroOpening, { ...zeroOpening, id: 53 }]));
  assert.throws(() => validateAppliedLineage(local, [...afterZeroOpening, { ...accounting, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterZeroOpening, { ...accounting, created_at: String(local[54].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterAccountability, { ...pickupScheduling, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterAccountability, { ...pickupScheduling, created_at: String(local[56].when + 1) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterPickupScheduling, { ...uberQuoteSettings, hash: "0".repeat(64) }]));
  assert.throws(() => validateAppliedLineage(local, [...afterPickupScheduling, { ...uberQuoteSettings, created_at: String(local[57].when + 1) }]));
});
