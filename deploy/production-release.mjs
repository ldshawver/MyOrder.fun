#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createDecipheriv, createECDH, createHash, scryptSync, X509Certificate } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { fileURLToPath } from "node:url";

export const FROZEN_RELEASE = Object.freeze({
  // The replacement candidate must descend from the previously approved
  // application candidate; deployment-only successors cannot change it. The
  // former candidate's images are superseded after its audit-integrity fix.
  sha: "68bcdf9f776a46a79a65d4a8680534e99e1919fd",
  tree: "62b17c618a039694e9208f32b0c5ec61f733d644",
});
export const APPROVED_RELEASE = Object.freeze({
  sha: "bdaee80ee7425a1116eba66744b7df4197e67928",
  tree: "4c2efb71aa8147fd179a6c13962b09c47677c62f",
  // Production's containerd-backed Docker image store reports the immutable
  // manifest digest as image.Id. Keep registry manifests and their referenced
  // image-config digests separate so neither identity can stand in for the other.
  manifests: Object.freeze({
    api: "sha256:1e0af42ee10470ac470df73942283ab6e743d7447318fa7899fdab0aaa9aa8ee",
    platform: "sha256:49e26dcb0fb6c64243be1e8492d82d7da5ab03f912b8bfe4cb24907fb3b64c14",
    migrate: "sha256:fc55e5557717e9d16b857b4d40b65017ede6f619d9fd26e6322d90135476d2f0",
  }),
  configs: Object.freeze({
    api: "sha256:2cd05f0852148ec298e147a6768297b816a79d313618048ec6ac8dbaf57cf7e4",
    platform: "sha256:79b4d8dde8e8f4a716c4c713fbff08e3079c139b1b5dea3a545ace06eb389bf0",
    migrate: "sha256:dd97ca7dfc448671fb942b6e1d90009c2c8b40769a462cc4bb52883c4aad299f",
  }),
  revisions: Object.freeze({
    api: "bdaee80ee7425a1116eba66744b7df4197e67928",
    platform: "bdaee80ee7425a1116eba66744b7df4197e67928",
    migrate: "bdaee80ee7425a1116eba66744b7df4197e67928",
  }),
  references: Object.freeze({
    api: "ghcr.io/ldshawver/myorder-api@sha256:1e0af42ee10470ac470df73942283ab6e743d7447318fa7899fdab0aaa9aa8ee",
    platform: "ghcr.io/ldshawver/myorder-platform@sha256:49e26dcb0fb6c64243be1e8492d82d7da5ab03f912b8bfe4cb24907fb3b64c14",
    migrate: "ghcr.io/ldshawver/myorder-migrate@sha256:fc55e5557717e9d16b857b4d40b65017ede6f619d9fd26e6322d90135476d2f0",
  }),
});
// Candidate is pinned separately; this alternate controller is for FAQ/report-only
// application code, with no reviewed-v1 payment writer.
export const APPROVED_REVIEWED_CHECKOUT_WRITER=false;
const FAQ_ONLY_CANDIDATE_SHA="bdaee80ee7425a1116eba66744b7df4197e67928";
const FAQ_ONLY_CANDIDATE_TREE="4c2efb71aa8147fd179a6c13962b09c47677c62f";
const APPROVED_PREDECESSOR = Object.freeze({
  // Last successful guarded production deployment (run 52173259978).
  // Preflight rechecks the actual runtime. This rollback target is application-only.
  sha: "a90ad4663f03cb395f98761d114912775caaa6ed",
  api: "sha256:8b33c4ff1783f3864ca9f3144503a909583c81561828195e804999fcba6808b7",
  platform: "sha256:a1cc8ffc624871d0f2656d982f5f975d0239bde2ee47cdfdf2db78046ce5f101",
});
export const PRODUCTION_BASELINE = Object.freeze({
  // Verified from the live Compose containers before preparing this release.
  apiImage: APPROVED_PREDECESSOR.api,
  apiRevision: APPROVED_PREDECESSOR.sha,
  apiReference: `ghcr.io/ldshawver/myorder-api@${APPROVED_PREDECESSOR.api}`,
  apiProvenance: "runtime-identity-verified",
  platformImage: APPROVED_PREDECESSOR.platform,
  platformRevision: APPROVED_PREDECESSOR.sha,
  platformReference: `ghcr.io/ldshawver/myorder-platform@${APPROVED_PREDECESSOR.platform}`,
  platformProvenance: "runtime-identity-verified",
  nginxImage: "sha256:8b1e78743a03dbb2c95171cc58639fef29abc8816598e27fb910ed2e621e589a",
  nginxReference: "nginx:alpine",
  databaseImage: "sha256:16bc17c64a573ef34162af9298258d1aec548232985b33ed7b1eac33ba35c229",
  databaseReference: "postgres:16-alpine",
});
export const PRESERVED_SNAPSHOT = Object.freeze({
  // Guarded rehearsal run 39771000177 selected this exact archive, logged
  // this digest, and completed the isolated 0077 restore rehearsal before
  // guarded preflight run 39771583853 passed.
  archiveName: "alavont-before-5dd5b258f0b932e9a9ea4888af00a857d7d10146-20261022T103613Z.dump",
  archiveSha256: "059e28765fbdda27e9072497364e16b36e25e97968d4972c03326f4af2f2ac9e",
  rehearsalWorkflowRun: "39771000177",
  sourceApiRevision: "3e5a5c833b93c0e5c345cb2d2f2f9537400d16cb",
  sourceApiImage: "sha256:8e8299bb7b92ada12827071578987463ba9dfb97ece47235b4856f097dc5e154",
  sourcePlatformRevision: "3e5a5c833b93c0e5c345cb2d2f2f9537400d16cb",
  sourcePlatformImage: "sha256:ac052a7439d4cabacbbf1bdddef9f375f5220379d871970f5e2b050870c348cf",
  targetSha: "5dd5b258f0b932e9a9ea4888af00a857d7d10146",
  targetTree: "bd96df1c597e64d17c1aaa47f0d0201115a89173",
});
export const MIGRATION_0077 = Object.freeze({
  tag: "0077_catalogue_inventory_reconciliation",
  timestamp: "1792440000000",
  sha256: "29b98289bd97b1c4781495a93d3d034f03a0daa503a96adfda035d2a3aeecd6b",
});
export const MIGRATION_0078 = Object.freeze({
  tag: "0078_inventory_history_baseline_repair",
  timestamp: "1792785600000",
  sha256: "9d62687484ce3bdea6a0b127411643125739ec198644793b247313a92b2b78a4",
});
export const MIGRATION_0079 = Object.freeze({
  tag: "0079_verified_zero_opening_counts",
  timestamp: "1793044800000",
  sha256: "04105fcffc7f6219c4059a34739d4f26d96a233aa58a8a063e80e98ba4758aa6",
});
export const MIGRATION_0080 = Object.freeze({
  tag: "0080_csr_delivery_closeout_accounting",
  timestamp: "1793231605334",
  sha256: "b01b36c35c0cf6cf80583d8d11accd8dbd6b7a6a7e9396f0bc582f161f1f517e",
});
export const MIGRATION_0081 = Object.freeze({
  tag: "0081_csr_inventory_accountability",
  timestamp: "1793318400000",
  sha256: "ba37c03f6d5a20a3f8a9bcbf4688a270d01bad9c58dabcf4eb85567f5e2ba521",
});
export const MIGRATION_0082 = Object.freeze({
  tag: "0082_location_pickup_scheduling",
  timestamp: "1793404800000",
  sha256: "b44416543abd37738b96d5b5f02d1d91bbbd484bd2ee0f78459759f152fded3d",
});
export const MIGRATION_0083 = Object.freeze({
  tag: "0083_uber_quote_authoritative_settings",
  timestamp: "1793408400000",
  sha256: "57ea3f4656f845d903ff698c4f9143ac2f14ffef1f96d737fb6c66557abd50a4",
});
const FORWARD_MIGRATIONS = Object.freeze([
  { tag: "0084_durable_checkout_quotes", sha256: "e0cfbc21c3295a1f6110c46386154ec0564fd3a0dd5a53a526e1a5c797cb30f3" },
  { tag: "0085_order_fulfillment_groups", sha256: "991bfb6c9f7e9dceb1cb9fdae151e9c33c0697d1285bd2eb85493a2bed011162" },
  { tag: "0086_carrier_quotes", sha256: "557d8aab6d3015b89fb2c0966a886a17ce77843006216192a604137bb9f29328" },
  { tag: "0087_cj_fulfillment_events", sha256: "0c619f151b0bb2ee407c27396d6a22f91b3c83ae3773fa240c58ff23a46bb281" },
]);
const STOREFRONT_CLOSURE_MIGRATION = Object.freeze({ tag: "0088_storefront_closures", sha256: "9fb0386f3bef0aed5abba2d80a2efcb8b99e6b70f866dfb60f2d3e22f03f0c87" });
const HOLIDAY_DECORATIONS_MIGRATION = Object.freeze({ tag: "0089_holiday_decorations", sha256: "d5feb28cabdddd06d950cf88927183a65b3bd534b0c1f52e8414efb6cb603d9b" });
const STAFF_SESSIONS_MIGRATION = Object.freeze({ tag: "0090_staff_active_sessions", sha256: "58ff460e07cc966ef213de89fa2d8e935500f9d9fdcb33fb3da801716c759c7d" });
const CUSTOMER_DEBT_MIGRATION = Object.freeze({ tag: "0091_customer_amounts_owed", sha256: "58ed4f8cf82f4346cc0116c8b8ffe13b01dcb324ed25014b76d1dcea48dc5cb3" });
const SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION = Object.freeze({ tag: "0092_shift_inventory_override_codes", sha256: "106466a1d8a65ab03c9733dfbbb25b98c143c0a8842f29350d60ec9d187c423b" });
const POST_0092_MIGRATIONS = Object.freeze([
  { tag: "0093_crawler_visibility_policies", sha256: "eba161a3204e5ec04fee052727dabde1c192bbf42df2a395abd29f9ac8bfefd6" },
  { tag: "0094_payment_review_inventory_recovery", sha256: "00fe5a2ccf81c71853d4ff04dc4b14eef5665a9d75af4062d9ba5f8d5c34dc6d" },
  { tag: "0095_digital_checkout_attempts", sha256: "2048ae3508ec9630c27c22ee8a5612b373afdb10b68509b6e07f0bc58c89212a" },
  { tag: "0096_digital_checkout_attempt_inventory_snapshots", sha256: "b5414db8a9f699c7437affabadec4a71ee67c562cd219229ac8d173cb650d529" },
]);
const ZAPPY_SUPPORT_MIGRATION = Object.freeze({
  tag: "0097_zappy_support_chat",
  sha256: "afa033fd3f606a7d863e2f18a45e658ec5b34549bab5b293eb61775b96a762a2",
});
const CSR_CLAIM_ALERT_MIGRATION = Object.freeze({
  tag: "0098_csr_claim_alerts",
  sha256: "f7dd4173290f350f469cd7d5427ce07f291caf1aa2043f3aabfb5bc8a15079ac",
});
const ZAPPY_CAMPAIGN_MIGRATION = Object.freeze({
  tag: "0099_zappy_scheduled_campaigns",
  sha256: "12c776d528dedcb846dc6a00f0e81d67a8d84bbe96173cc5401e4c782f2cc826",
});
const ZAPPY_ADI_HANDOFF_MIGRATION = Object.freeze({
  tag: "0100_zappy_adi_csr_handoff", timestamp:"1799474400000",
  sha256:"00504ff9faa8d0ae9b3aa69be8291d6e3cffa208bd648383f8508faccc955ad6",
});
const ZAPPY_KNOWLEDGE_MIGRATION = Object.freeze({
  tag: "0101_zappy_tenant_knowledge", timestamp:"1799478000000",
  sha256:"94d797f03ac7b40b8be74ef8bcbd1e5bb65b74f54899feabeebfd4da272fe1f5",
});
const CUSTOMER_ALERT_MIGRATION = Object.freeze({
  tag:"0102_customer_order_credit_alerts",timestamp:"1799481600000",
  sha256:"20eb922c0efc2250f8003a6ffdc10ce87d4d8dc2b58470e69911a43256fcd03a",
});
const customerAlertFunctions = [
  ["enqueue_customer_placed_alert()", "13615cb4607ba9c4a0e8e15fdabee60fe81c2c769223551909b0f5ef99c7783b","plpgsql","v","trigger"],
  ["customer_order_is_pickup_ready(orders)","410f00ebdf465e864d45b3a6396ee269728d6fde193c3610d769bb814fb49a9f","sql","s","boolean"],
  ["preserve_customer_ready_timestamp()","e4feac78e682d5ebcaf8b9146a34eb57fa60815560b186f82650b0fcce28504a","plpgsql","v","trigger"],
  ["enqueue_customer_ready_alert()","4de0e5f4fb44661fd6800d256f6246977e48259bd5adb851a5683cdef71d179e","plpgsql","v","trigger"],
  ["notify_customer_credit_addition()","3e33005b9fc7a6b40a3c79e77f8ee18cf9bcd577e8357b1d16988eae1fb68d74","plpgsql","v","trigger"],
];
const customerAlertTriggers = [
  ["customer_order_placed_alert","order_notification_events","enqueue_customer_placed_alert()",5],
  ["customer_order_preserve_ready","orders","preserve_customer_ready_timestamp()",19],
  ["customer_order_ready_alert","orders","enqueue_customer_ready_alert()",17],
  ["customer_credit_added_alert","customer_credit_ledger","notify_customer_credit_addition()",5],
];
const customerAlertAbsentSql = [
  "to_regclass('public.customer_order_alert_jobs') IS NULL",
  "to_regclass('public.customer_order_alert_jobs_id_seq') IS NULL",
  "to_regclass('public.customer_order_alert_due_idx') IS NULL",
  ...customerAlertFunctions.map(([signature])=>`to_regprocedure('public.${signature}') IS NULL`),
  ...customerAlertTriggers.map(([name])=>`NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='${name}' AND NOT tgisinternal)`),
].join(" AND ");
const customerAlertPresentSql = `
  to_regclass('public.customer_order_alert_jobs') IS NOT NULL
  AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='customer_order_alert_jobs')=14
  AND NOT EXISTS (SELECT 1 FROM (VALUES
    ('id','int8','NO'),('tenant_id','int4','NO'),('order_id','int4','NO'),('customer_id','int4','NO'),
    ('kind','text','NO'),('ready_at','timestamptz','YES'),('due_at','timestamptz','NO'),('expires_at','timestamptz','NO'),
    ('state','text','NO'),('attempts','int4','NO'),('lease_until','timestamptz','YES'),('failure_class','text','YES'),
    ('completed_at','timestamptz','YES'),('created_at','timestamptz','NO')
  ) e(column_name,udt_name,is_nullable) WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema='public' AND c.table_name='customer_order_alert_jobs' AND c.column_name=e.column_name
      AND c.udt_name=e.udt_name AND c.is_nullable=e.is_nullable))
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.customer_order_alert_jobs') AND convalidated)=8
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.customer_order_alert_jobs') AND convalidated
    AND pg_get_constraintdef(oid,true) IN (
      'PRIMARY KEY (id)','UNIQUE (tenant_id, order_id, kind)',
      'FOREIGN KEY (tenant_id, order_id) REFERENCES orders(tenant_id, id) ON DELETE CASCADE',
      'FOREIGN KEY (tenant_id, customer_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE',
      $$CHECK (kind = ANY (ARRAY['placed'::text, 'ready'::text, 'pickup_reminder'::text, 'pickup_sms'::text]))$$,
      $$CHECK (state = ANY (ARRAY['queued'::text, 'processing'::text, 'succeeded'::text, 'skipped'::text, 'failed'::text, 'uncertain'::text]))$$,
      $$CHECK (attempts >= 0 AND attempts <= 20)$$,
      $$CHECK (kind = 'placed'::text OR ready_at IS NOT NULL)$$
    ))=8
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.customer_order_alert_due_idx')
    AND indrelid=to_regclass('public.customer_order_alert_jobs') AND indisvalid AND indisready
    AND pg_get_indexdef(indexrelid) LIKE '%USING btree (due_at, id)%'
    AND pg_get_expr(indpred,indrelid)=$$(state = ANY (ARRAY['queued'::text, 'processing'::text]))$$)
  AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='customer_order_alert_jobs'
    AND ((column_name='id' AND column_default LIKE 'nextval(%customer_order_alert_jobs_id_seq%') OR
      (column_name='state' AND column_default=$$'queued'::text$$) OR (column_name='attempts' AND column_default='0') OR
      (column_name='created_at' AND column_default='now()')))=4
  AND ${customerAlertFunctions.map(([signature,digest,lang,volatility,ret])=>`EXISTS (SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure('public.${signature}') AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='${digest}'
    AND l.lanname='${lang}' AND p.provolatile='${volatility}' AND NOT p.prosecdef AND p.proconfig IS NULL AND p.prorettype='${ret}'::regtype)`).join(" AND ")}
  AND ${customerAlertTriggers.map(([name,table,fn,type])=>`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='${name}' AND tgrelid=to_regclass('public.${table}')
    AND tgfoid=to_regprocedure('public.${fn}') AND tgtype=${type} AND tgenabled='O' AND NOT tgisinternal AND tgqual IS NULL AND tgnargs=0
    ${table==="orders"?"AND (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute WHERE attrelid=tgrelid AND attnum=ANY(tgattr))=ARRAY['fulfillment_status','ready_at','status']":"AND cardinality(tgattr)=0"})`).join(" AND ")}
`;
const integratedSupportBoundary = `
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='support_threads' AND column_name='state' AND udt_name='text'
    AND is_nullable='NO' AND column_default=$$'assistant'::text$$)
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.support_threads')
    AND conname='support_threads_state_valid' AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid,true)=$$CHECK (state = ANY (ARRAY['assistant'::text, 'queued'::text, 'claimed'::text, 'closed'::text]))$$)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.support_threads_active_context')
    AND indisunique AND indisvalid AND indisready AND pg_get_expr(indpred,indrelid)='(state <> ''closed''::text)')
`;
const supportHandoffSchemaSql = `
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='support_threads' AND column_name='escalation_reason' AND udt_name='text' AND is_nullable='YES')
  AND to_regclass('public.support_escalation_jobs') IS NOT NULL
  AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='support_escalation_jobs')=13
  AND NOT EXISTS (SELECT 1 FROM (VALUES
    ('id','uuid','NO'),('tenant_id','int4','NO'),('thread_id','uuid','NO'),('escalation_id','uuid','NO'),
    ('recipient_user_id','int4','NO'),('recipient_shift_id','int4','NO'),('channel','text','NO'),
    ('state','text','NO'),('next_attempt_at','timestamptz','NO'),('attempts','int4','NO'),
    ('provider_reference','text','YES'),('created_at','timestamptz','NO'),('updated_at','timestamptz','NO')
  ) e(column_name,udt_name,is_nullable) WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema='public' AND c.table_name='support_escalation_jobs' AND c.column_name=e.column_name
      AND c.udt_name=e.udt_name AND c.is_nullable=e.is_nullable))
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.support_escalation_jobs') AND contype='p' AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (id)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.support_escalation_jobs') AND conname='support_escalation_jobs_once'
    AND contype='u' AND convalidated AND pg_get_constraintdef(oid)='UNIQUE (thread_id, escalation_id, recipient_user_id, recipient_shift_id, channel)')
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.support_escalation_jobs') AND contype='f' AND convalidated
    AND pg_get_constraintdef(oid) IN ('FOREIGN KEY (tenant_id) REFERENCES tenants(id)','FOREIGN KEY (thread_id) REFERENCES support_threads(id) ON DELETE CASCADE','FOREIGN KEY (recipient_user_id) REFERENCES users(id)'))=3
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.support_escalation_jobs')
    AND contype='c' AND convalidated AND conname IN ('support_escalation_jobs_channel_check','support_escalation_jobs_state_check','support_escalation_jobs_shift_positive')
    AND pg_get_constraintdef(oid,true) IN (
      $$CHECK (channel = ANY (ARRAY['push'::text, 'sms'::text]))$$,
      $$CHECK (state = ANY (ARRAY['queued'::text, 'processing'::text, 'succeeded'::text, 'skipped'::text, 'cancelled'::text, 'uncertain'::text, 'failed'::text]))$$,
      $$CHECK (recipient_shift_id > 0)$$
    ))=3
  AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='support_escalation_jobs' AND
    ((column_name='state' AND column_default=$$'queued'::text$$) OR (column_name='attempts' AND column_default='0') OR (column_name='id' AND column_default='gen_random_uuid()')))=3
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.support_escalation_jobs') AND conname='support_escalation_jobs_shift_positive' AND pg_get_constraintdef(oid)='CHECK ((recipient_shift_id > 0))')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.support_escalation_jobs_due') AND indrelid=to_regclass('public.support_escalation_jobs') AND indisvalid AND indisready
    AND pg_get_indexdef(indexrelid) LIKE '%USING btree (state, next_attempt_at)')
`;
const zappyKnowledgeSchemaSql = `
  to_regclass('public.zappy_knowledge_revisions') IS NOT NULL
  AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='zappy_knowledge_revisions')=11
  AND NOT EXISTS (SELECT 1 FROM (VALUES
    ('tenant_id','int4','NO'),('entry_id','uuid','NO'),('version','int4','NO'),('status','text','NO'),
    ('category','text','NO'),('question','text','NO'),('aliases','_text','NO'),('answer','text','NO'),
    ('actor_id','int4','NO'),('origin','text','NO'),('created_at','timestamptz','NO')
  ) e(column_name,udt_name,is_nullable) WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema='public' AND c.table_name='zappy_knowledge_revisions' AND c.column_name=e.column_name AND c.udt_name=e.udt_name AND c.is_nullable=e.is_nullable))
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_knowledge_revisions') AND contype='p' AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (tenant_id, entry_id, version)')
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_knowledge_revisions') AND contype='f' AND convalidated
    AND pg_get_constraintdef(oid) IN ('FOREIGN KEY (tenant_id) REFERENCES tenants(id)','FOREIGN KEY (actor_id) REFERENCES users(id)'))=2
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_knowledge_revisions')
    AND contype='c' AND convalidated AND conname IN ('zappy_knowledge_revisions_version_check','zappy_knowledge_revisions_status_check','zappy_knowledge_revisions_category_check','zappy_knowledge_revisions_question_check','zappy_knowledge_revisions_aliases_check','zappy_knowledge_revisions_answer_check','zappy_knowledge_revisions_origin_check')
    AND pg_get_constraintdef(oid,true) IN (
      $$CHECK (version > 0)$$,$$CHECK (status = ANY (ARRAY['draft'::text, 'published'::text, 'disabled'::text]))$$,
      $$CHECK (category = ANY (ARRAY['membership'::text, 'checkout'::text, 'pickup_delivery'::text, 'order_status'::text, 'credit'::text, 'general'::text]))$$,
      $$CHECK (length(question) >= 5 AND length(question) <= 240)$$,$$CHECK (cardinality(aliases) <= 6)$$,
      $$CHECK (length(answer) >= 5 AND length(answer) <= 1200)$$,$$CHECK (origin = ANY (ARRAY['admin'::text, 'csr'::text]))$$
    ))=7
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.zappy_knowledge_latest_idx') AND indrelid=to_regclass('public.zappy_knowledge_revisions') AND indisvalid AND indisready AND pg_get_indexdef(indexrelid) LIKE '%USING btree (tenant_id, entry_id, version DESC)')
`;
const csrClaimSchemaSql = `
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='order_notification_jobs' AND column_name='recipient_shift_id'
    AND udt_name='int4' AND is_nullable='YES')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
    AND conname='order_notification_jobs_recipient_shift_fk' AND contype='f' AND convalidated
    AND confrelid=to_regclass('public.lab_tech_shifts')
    AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (tenant_id, recipient_shift_id) REFERENCES lab_tech_shifts(tenant_id, id)%')
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
    AND conname IN ('order_notification_jobs_csr_recipient_check','order_notification_jobs_claim_state_check')
    AND contype='c' AND convalidated)=2
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
    AND conname='order_notification_jobs_notification_type_check' AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%csr_claim_push%' AND pg_get_constraintdef(oid) LIKE '%csr_claim_sms%')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
    AND conname='order_notification_jobs_state_check' AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%claim_queued%' AND pg_get_constraintdef(oid) LIKE '%claim_processing%')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.order_notification_jobs_claim_due_idx')
    AND indrelid=to_regclass('public.order_notification_jobs') AND indisvalid AND indisready
    AND pg_get_expr(indpred,indrelid) LIKE '%claim_queued%' AND pg_get_expr(indpred,indrelid) LIKE '%claim_processing%')
`;
const zappyCampaignSchemaSql = `
  to_regclass('public.zappy_campaigns') IS NOT NULL AND to_regclass('public.zappy_campaign_recipients') IS NOT NULL
  AND to_regclass('public.zappy_campaign_impressions') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM (VALUES
    ('zappy_campaigns','id','uuid','NO'),('zappy_campaigns','tenant_id','int4','NO'),
    ('zappy_campaigns','kind','text','NO'),('zappy_campaigns','steps','jsonb','NO'),
    ('zappy_campaigns','starts_at','timestamptz','NO'),('zappy_campaigns','ends_at','timestamptz','YES'),
    ('zappy_campaigns','repeat_count','int4','YES'),('zappy_campaigns','cancelled_at','timestamptz','YES'),
    ('zappy_campaigns','created_at','timestamptz','NO'),('zappy_campaigns','created_by_user_id','int4','NO'),
    ('zappy_campaign_recipients','tenant_id','int4','NO'),('zappy_campaign_recipients','campaign_id','uuid','NO'),
    ('zappy_campaign_recipients','user_id','int4','NO'),('zappy_campaign_recipients','show_count','int4','NO'),
    ('zappy_campaign_recipients','acknowledged_at','timestamptz','YES'),
    ('zappy_campaign_impressions','tenant_id','int4','NO'),('zappy_campaign_impressions','campaign_id','uuid','NO'),
    ('zappy_campaign_impressions','user_id','int4','NO'),('zappy_campaign_impressions','session_hash','text','NO'),
    ('zappy_campaign_impressions','presented_at','timestamptz','NO')
  ) expected(table_name,column_name,udt_name,is_nullable) WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public' AND c.table_name=expected.table_name
      AND c.column_name=expected.column_name AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable))
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaigns')
    AND contype='p' AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (id)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaigns')
    AND contype='u' AND convalidated AND pg_get_constraintdef(oid)='UNIQUE (tenant_id, id)')
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaigns') AND contype='c' AND convalidated)=5
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaigns') AND contype='f' AND convalidated)=2
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_recipients')
    AND contype='p' AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (tenant_id, campaign_id, user_id)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_recipients')
    AND contype='f' AND convalidated AND confrelid=to_regclass('public.zappy_campaigns') AND confdeltype='c'
    AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (tenant_id, campaign_id) REFERENCES zappy_campaigns(tenant_id, id)%')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_recipients')
    AND contype='f' AND convalidated AND confrelid=to_regclass('public.users') AND confdeltype='c'
    AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)%')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_recipients') AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%show_count >= 0%')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_impressions')
    AND contype='p' AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (tenant_id, campaign_id, user_id, session_hash)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_impressions')
    AND contype='f' AND convalidated AND confrelid=to_regclass('public.zappy_campaign_recipients') AND confdeltype='c'
    AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (tenant_id, campaign_id, user_id) REFERENCES zappy_campaign_recipients(tenant_id, campaign_id, user_id)%')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.zappy_campaign_impressions') AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%session_hash%' AND pg_get_constraintdef(oid) LIKE '%[0-9a-f]{64}%')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.zappy_campaigns_window_idx')
    AND indrelid=to_regclass('public.zappy_campaigns') AND indisvalid AND indisready)
`;
const zappySupportSchemaSql = `
  to_regclass('public.support_threads') IS NOT NULL
  AND to_regclass('public.support_messages') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.support_threads_active_context')
    AND indisunique AND indisvalid AND indisready)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.support_threads_queue')
    AND indisvalid AND indisready)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.support_messages_timeline')
    AND indisvalid AND indisready)
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.support_messages')
    AND conname='support_messages_idempotency' AND contype='u' AND convalidated)
`;
const customerDebtSchemaSql = `
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='customer_credit_accounts' AND column_name='amount_owed'
    AND data_type='numeric' AND numeric_precision=12 AND numeric_scale=2
    AND is_nullable='NO' AND column_default ~ '^0')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.customer_credit_accounts')
    AND conname='customer_credit_accounts_amount_owed_check' AND contype='c' AND convalidated
    AND pg_get_constraintdef(oid)='CHECK ((amount_owed >= (0)::numeric))')
`;
const shiftInventoryOverrideCodesSchemaSql = `
  to_regclass('public.shift_inventory_override_codes') IS NOT NULL
  AND (SELECT count(*) FROM information_schema.columns
       WHERE table_schema='public' AND table_name='shift_inventory_override_codes')=11
  AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('id','int4','NO'), ('tenant_id','int4','NO'), ('box_assignment_id','text','NO'),
      ('code_hash','text','NO'), ('generated_by_user_id','int4','NO'),
      ('expires_at','timestamptz','NO'), ('redeemed_at','timestamptz','YES'),
      ('redeemed_by_user_id','int4','YES'), ('redeemed_shift_id','int4','YES'),
      ('discrepancy_snapshot','json','YES'), ('created_at','timestamptz','NO')
    ) AS expected(column_name, udt_name, is_nullable)
    WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema='public' AND c.table_name='shift_inventory_override_codes'
        AND c.column_name=expected.column_name AND c.udt_name=expected.udt_name
        AND c.is_nullable=expected.is_nullable)
  )
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.shift_inventory_override_codes'::regclass
    AND conname='shift_inventory_override_codes_pkey' AND contype='p' AND convalidated)
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.shift_inventory_override_codes'::regclass
    AND conname='shift_inventory_override_codes_tenant_code_hash_unique' AND contype='u' AND convalidated)
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.shift_inventory_override_codes'::regclass
    AND contype='f' AND convalidated)=4
  AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE c.relname='shift_inventory_override_codes_redeem_idx' AND i.indisvalid AND i.indisready
      AND pg_get_expr(i.indpred, i.indrelid)='(redeemed_at IS NULL)')
`;
const staffSessionSchemaSql = `
  (SELECT count(*) FROM information_schema.columns
   WHERE table_schema='public' AND table_name='staff_active_sessions'
     AND is_nullable='NO'
     AND ((column_name IN ('clerk_user_id','clerk_session_id') AND data_type='text')
       OR (column_name IN ('session_started_at','last_activity_at') AND data_type='timestamp with time zone')))=4
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.staff_active_sessions')
    AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (clerk_user_id)')
`;
const PRODUCTION_PREDECESSOR_LEDGER_ROWS = 66;
const PRODUCTION_TARGET_LEDGER_ROWS = 67;
const PRODUCTION_CURRENT_LEDGER_ROWS = 71;
const PRODUCTION_ZAPPY_LEDGER_ROWS = 72;
const PRODUCTION_CSR_ALERT_LEDGER_ROWS = 73;
const PRODUCTION_ZAPPY_CAMPAIGN_LEDGER_ROWS = 74;
const ZAPPY_CAMPAIGN_RELEASE_LEDGER_ROWS = Object.freeze([PRODUCTION_ZAPPY_LEDGER_ROWS, PRODUCTION_CSR_ALERT_LEDGER_ROWS, PRODUCTION_ZAPPY_CAMPAIGN_LEDGER_ROWS]);
const INTEGRATED_RELEASE_LEDGER_ROWS = Object.freeze([74,75,76]);
const PRODUCTION_INTEGRATED_LEDGER_ROWS = 77;
const CUSTOMER_ALERT_RELEASE_ROWS = Object.freeze([76,77]);
const VERIFIED_RESTORE_LEDGER_ROWS = [51, 52, 53, 54, 55, 56, 58, 62, 63, 64, 65, PRODUCTION_PREDECESSOR_LEDGER_ROWS, PRODUCTION_TARGET_LEDGER_ROWS, PRODUCTION_CURRENT_LEDGER_ROWS, ...ZAPPY_CAMPAIGN_RELEASE_LEDGER_ROWS,75,76,77];
const fulfillmentSchemaSql = [
  "checkout_quotes", "order_fulfillment_groups", "carrier_quotes", "cj_order_fulfillments", "cj_fulfillment_events",
].map(table => `to_regclass('public.${table}') IS NOT NULL`).join(" AND ");
const storefrontClosureSchemaSql = `
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.storefront_closures')
      AND conname = 'storefront_closures_tenant_id_fkey'
      AND confrelid = to_regclass('public.tenants')
      AND contype = 'f' AND convalidated
  )
  AND (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = to_regclass('public.storefront_closures')
      AND convalidated AND conname IN (
        'storefront_closures_pkey',
        'storefront_closures_version_positive',
        'storefront_closures_windows_array'
      )
  ) = 3
`;
const holidayDecorationsSchemaSql = `
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.holiday_decorations')
      AND conname = 'holiday_decorations_tenant_id_fkey'
      AND confrelid = to_regclass('public.tenants')
      AND contype = 'f' AND confdeltype = 'c' AND convalidated
  )
  AND (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = to_regclass('public.holiday_decorations')
      AND convalidated AND conname IN (
        'holiday_decorations_pkey',
        'holiday_decorations_version_positive'
      )
  ) = 2
  AND (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'holiday_decorations'
      AND is_nullable = 'NO' AND (
        (column_name IN ('tenant_id', 'version') AND udt_name = 'int4')
        OR (column_name = 'preferences' AND udt_name = 'jsonb')
      )
  ) = 3
`;
let releaseIdentity = APPROVED_RELEASE;
export const PRODUCTION = Object.freeze({
  root: "/opt/alavont",
  project: "deploy",
  database: "alavont",
  dbService: "db",
  apiService: "api",
  safeServices: ["db", "api", "platform", "nginx", "migrate"],
});

export const PRODUCTION_STEPS = Object.freeze([
  "validate",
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
]);

// Mirrors collapseWooVariations in routes/public-catalog.ts (V2.2.18+): the
// public catalogue lists one card per Woo product, not one per variation row.
// A product counts when at least one of its rows is available and published,
// and its parent row (woo_variation_id IS NULL), if present, is published.
export const PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL = `
        SELECT count(*) FROM (
          SELECT ci.woo_product_id,
            bool_or(ci.is_available=true AND published) AS sellable,
            bool_or(ci.woo_variation_id IS NULL AND NOT published) AS hidden_parent
          FROM (
            SELECT ci.*,
              (NOT coalesce(ci.metadata,'{}'::jsonb) @> '{"isVisible":false}'::jsonb
               AND NOT coalesce(ci.metadata,'{}'::jsonb) @> '{"archived":true}'::jsonb
               AND NOT coalesce(ci.metadata,'{}'::jsonb) @> '{"safeOnlyDuplicate":true}'::jsonb
               AND NOT coalesce(ci.metadata,'{}'::jsonb) @> '{"complianceHold":true}'::jsonb
               AND ci.metadata->>'mergedIntoCatalogItemId' IS NULL) AS published
            FROM catalog_items ci
            JOIN tenants t ON t.id=ci.tenant_id
            WHERE t.status='active'
              AND ci.is_woo_managed=true
              AND ci.merchant_product_source='woo'
              AND ci.woo_product_id IS NOT NULL
              AND ci.woo_product_id<>''
          ) ci
          GROUP BY ci.woo_product_id
        ) products
        WHERE sellable AND NOT hidden_parent
      `;

export const PRODUCTION_SMOKE_DOCKER_CHECKS = Object.freeze({
  activeTenantProjection: "production smoke active-tenant projection",
  catalogueEligibilityProjection:
    "production smoke catalogue-eligibility projection",
  composeServiceInventory: "production smoke Compose service inventory",
  projectContainerInventory: "production smoke project container inventory",
  containerMetadataInspection: "production smoke container metadata inspection",
  recentServiceLogReview: "production smoke recent service-log review",
});

export const EXPECTED_PRODUCTION_MIGRATIONS = Object.freeze([...FORWARD_MIGRATIONS, STOREFRONT_CLOSURE_MIGRATION, HOLIDAY_DECORATIONS_MIGRATION, STAFF_SESSIONS_MIGRATION, CUSTOMER_DEBT_MIGRATION, SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION].map(migration => migration.tag));
export const APPLIED_PRODUCTION_MIGRATIONS = Object.freeze([...EXPECTED_PRODUCTION_MIGRATIONS, ...POST_0092_MIGRATIONS.map(migration => migration.tag)]);
const ZAPPY_PRODUCTION_MIGRATIONS = Object.freeze([...APPLIED_PRODUCTION_MIGRATIONS, ZAPPY_SUPPORT_MIGRATION.tag]);
const CSR_ALERT_PRODUCTION_MIGRATIONS = Object.freeze([...ZAPPY_PRODUCTION_MIGRATIONS, CSR_CLAIM_ALERT_MIGRATION.tag]);
const ZAPPY_CAMPAIGN_PRODUCTION_MIGRATIONS = Object.freeze([...CSR_ALERT_PRODUCTION_MIGRATIONS, ZAPPY_CAMPAIGN_MIGRATION.tag]);
const INTEGRATED_PRODUCTION_MIGRATIONS = Object.freeze([...ZAPPY_CAMPAIGN_PRODUCTION_MIGRATIONS,ZAPPY_ADI_HANDOFF_MIGRATION.tag,ZAPPY_KNOWLEDGE_MIGRATION.tag]);

export function customerAlertSchemaSql(rows) {
  if (!CUSTOMER_ALERT_RELEASE_ROWS.includes(rows)) throw new Error("Unknown customer alert migration predecessor");
  return `(${integratedMigrationSchemaSql(76)}) AND (${rows===76?customerAlertAbsentSql:customerAlertPresentSql})`;
}
export function customerAlertMigrationPlan(rows) {
  if (!CUSTOMER_ALERT_RELEASE_ROWS.includes(rows)) throw new Error("Unknown customer alert migration predecessor");
  return rows===76?[[CUSTOMER_ALERT_MIGRATION,CUSTOMER_ALERT_MIGRATION.tag+".sql"]]:[];
}
export function classifyCustomerAlertLineage(output) {
  const summary=[...output.matchAll(/^\[migration-ledger\] recognized lineage preserved: (76|77)\/77\s*$/gm)];
  const applied=[...output.matchAll(/^\[migration-ledger\] APPLIED ([^ ]+) /gm)].map(x=>x[1]);
  const pending=[...output.matchAll(/^\[migration-ledger\] PENDING ([^ ]+) /gm)].map(x=>x[1]);
  if(summary.length!==1) throw new Error("Customer alert migration must be exact 76/77 or 77/77");
  const rows=Number(summary[0][1]), plan=customerAlertMigrationPlan(rows).map(([m])=>m.tag);
  const expected=rows===76?INTEGRATED_PRODUCTION_MIGRATIONS:[...INTEGRATED_PRODUCTION_MIGRATIONS,CUSTOMER_ALERT_MIGRATION.tag];
  const hashes=[ZAPPY_ADI_HANDOFF_MIGRATION,ZAPPY_KNOWLEDGE_MIGRATION,CUSTOMER_ALERT_MIGRATION].every(m=>{
    const status=plan.includes(m.tag)?"PENDING":"APPLIED";
    const lines=output.split("\n").filter(x=>x.startsWith(`[migration-ledger] APPLIED ${m.tag} `)||x.startsWith(`[migration-ledger] PENDING ${m.tag} `));
    return lines.length===1&&lines[0].trim()===`[migration-ledger] ${status} ${m.tag} sha256=${m.sha256}`;
  });
  if(applied.length!==rows||new Set(applied).size!==rows||!expected.every(x=>applied.includes(x))||JSON.stringify(pending)!==JSON.stringify(plan)||!hashes)
    throw new Error("Customer alert migration must be exact 76/77 or 77/77");
  return {rows,state:rows===76?"pending":"applied"};
}
export function assertCustomerAlertRuntimeBoundary(boundary, baseline, approved) {
  if (boundary.rows===76&&boundary.state==="pending"&&baseline&&!approved) return true;
  if (boundary.rows===77&&boundary.state==="applied"&&!baseline&&approved) return true;
  throw new Error("Customer alert schema and runtime identity mismatch; no old writer may run after migration");
}
export function customerAlertRollbackDisposition({apiStopAttempted,migrationStarted,replacementStarted,migrationBoundaryRows,priorIsBaseline,priorIsApproved}) {
  if (!mayRestoreRollbackApi({apiStopAttempted,migrationStarted,replacementStarted}) || migrationBoundaryRows!==76 || !priorIsBaseline || priorIsApproved) return "forward-only";
  return "restore-original-baseline";
}
export function integratedMigrationSchemaSql(ledgerRows) {
  if (!INTEGRATED_RELEASE_LEDGER_ROWS.includes(ledgerRows)) throw new Error("Unknown integrated migration predecessor");
  const handoffAbsent = `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='support_threads' AND column_name='escalation_reason')
    AND to_regclass('public.support_escalation_jobs') IS NULL AND to_regclass('public.support_escalation_jobs_due') IS NULL`;
  const knowledgeAbsent = `to_regclass('public.zappy_knowledge_revisions') IS NULL AND to_regclass('public.zappy_knowledge_latest_idx') IS NULL`;
  return `(${campaignMigrationSchemaSql(74)}) AND (${integratedSupportBoundary}) AND (${ledgerRows===74?handoffAbsent:supportHandoffSchemaSql}) AND (${ledgerRows===76?zappyKnowledgeSchemaSql:knowledgeAbsent})`;
}

export function integratedMigrationPlan(ledgerRows) {
  if (!INTEGRATED_RELEASE_LEDGER_ROWS.includes(ledgerRows)) throw new Error("Unknown integrated migration predecessor");
  return [ ...(ledgerRows===74 ? [[ZAPPY_ADI_HANDOFF_MIGRATION,ZAPPY_ADI_HANDOFF_MIGRATION.tag+".sql"]] : []),
    ...(ledgerRows<76 ? [[ZAPPY_KNOWLEDGE_MIGRATION,ZAPPY_KNOWLEDGE_MIGRATION.tag+".sql"]] : []) ];
}


/** Exact 72/73/74 physical boundary; no ledger-only, partially applied, or
 * unreviewed schema state may qualify. Safe to query read-only on predecessor. */
export function campaignMigrationSchemaSql(ledgerRows) {
  if (!ZAPPY_CAMPAIGN_RELEASE_LEDGER_ROWS.includes(ledgerRows))
    throw new Error("Unknown Zappy campaign migration predecessor");
  const csrAbsent = `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='order_notification_jobs' AND column_name='recipient_shift_id')
    AND to_regclass('public.order_notification_jobs_claim_due_idx') IS NULL
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
      AND conname IN ('order_notification_jobs_recipient_shift_fk','order_notification_jobs_csr_recipient_check','order_notification_jobs_claim_state_check'))
    AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
      AND conname='order_notification_jobs_notification_type_check' AND contype='c' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%staff_sms%' AND pg_get_constraintdef(oid) NOT LIKE '%csr_claim_%')
    AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.order_notification_jobs')
      AND conname='order_notification_jobs_state_check' AND contype='c' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%queued%' AND pg_get_constraintdef(oid) NOT LIKE '%claim_%')`;
  const campaignAbsent = `to_regclass('public.zappy_campaigns') IS NULL
    AND to_regclass('public.zappy_campaign_recipients') IS NULL AND to_regclass('public.zappy_campaign_impressions') IS NULL`;
  return `(${zappySupportSchemaSql}) AND (${ledgerRows===72?csrAbsent:csrClaimSchemaSql}) AND (${ledgerRows===74?zappyCampaignSchemaSql:campaignAbsent})`;
}

const preReleaseSchemaInvariants = (ledgerRows) => Object.freeze([
  Object.freeze({ id: "migration_ledger_rows", expected: String(ledgerRows), allowed: /^\d+$/ }),
  ...[
    "public.orders",
    "public.inventory_transaction_log",
    "public.inventory_reservations",
    "public.inventory_balances",
    "public.admin_settings",
    "public.tenants",
    "public.print_jobs",
    "public.woocommerce_webhook_events",
  ].map((id) => Object.freeze({ id, expected: "table", allowed: /^(?:table|partitioned table|index|partitioned index|view|materialized view|sequence|foreign table|other|missing)$/ })),
  ...[
    "public.admin_settings_tenant_id_unique_idx",
  ].map((id) => Object.freeze({ id, expected: "index", allowed: /^(?:table|partitioned table|index|partitioned index|view|materialized view|sequence|foreign table|other|missing)$/ })),
  Object.freeze({ id: "public.catalogue_inventory_reconciliation_events", expected: ledgerRows === 51 ? "missing" : "table", allowed: /^(?:table|partitioned table|index|partitioned index|view|materialized view|sequence|foreign table|other|missing)$/ }),
  Object.freeze({ id: "public.inventory_history_baseline_repair_events", expected: ledgerRows < 53 ? "missing" : "table", allowed: /^(?:table|partitioned table|index|partitioned index|view|materialized view|sequence|foreign table|other|missing)$/ }),
  Object.freeze({ id: "public.location_pickup_schedules", expected: ledgerRows >= 58 ? "table" : "missing", allowed: /^(?:table|partitioned table|index|partitioned index|view|materialized view|sequence|foreign table|other|missing)$/ }),
  ...[
    "orders.pickup_location_id",
    "orders.pickup_at",
    "orders.pickup_schedule_snapshot",
    "uber_direct_settings.pickup_latitude",
    "uber_direct_settings.pickup_longitude",
    "uber_direct_settings.external_store_id",
    "uber_direct_settings.pickup_window_minutes",
    "uber_direct_settings.dropoff_window_minutes",
    "uber_delivery_quotes.pickup_location_id",
    "uber_delivery_quotes.pickup_at",
    "uber_delivery_quotes.pickup_schedule_snapshot",
    "uber_delivery_quotes.manifest_total_value",
    "uber_delivery_quotes.external_store_id",
  ].map((id) => Object.freeze({ id: `public.${id}`, expected: ledgerRows >= 58 ? "present" : "missing", allowed: /^(?:present|missing)$/ })),
  ...[
    "public.catalog_items_tenant_id_id_unique",
    "public.inventory_locations_tenant_id_id_unique",
    "public.orders_tenant_id_id_unique",
    "public.users_tenant_id_id_unique",
    "public.tenants_slug_ci_unique_idx",
  ].map((id) => Object.freeze({ id, expected: "matching unique index", allowed: /^(?:matching unique index|present with unexpected definition|missing)$/ })),
  Object.freeze({ id: "admin_settings_duplicate_tenant_groups", expected: "0", allowed: /^\d+$/ }),
  Object.freeze({ id: "tenants_duplicate_casefolded_slug_groups", expected: "0", allowed: /^\d+$/ }),
]);
export const PRE_RELEASE_SCHEMA_INVARIANTS = preReleaseSchemaInvariants(56);

export function assertPreReleaseSchemaInvariantDiagnostics(rows, ledgerRows = 56) {
  if (!VERIFIED_RESTORE_LEDGER_ROWS.includes(ledgerRows))
    throw new Error("Isolated restore migration ledger length is not a recognized release predecessor");
  const invariants = preReleaseSchemaInvariants(ledgerRows);
  if (!Array.isArray(rows) || rows.length !== invariants.length)
    throw new Error("Isolated restore schema diagnostic result set is incomplete");
  const actualById = new Map();
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || typeof row.actual !== "string" || actualById.has(row.id))
      throw new Error("Isolated restore schema diagnostic result set is invalid");
    actualById.set(row.id, row.actual);
  }
  const failures = [];
  for (const invariant of invariants) {
    const actual = actualById.get(invariant.id);
    if (actual === undefined || !invariant.allowed.test(actual))
      throw new Error("Isolated restore schema diagnostic contained an unsafe or unknown value");
    if (actual !== invariant.expected)
      failures.push(`${invariant.id} expected=${invariant.expected} actual=${actual}`);
  }
  if (failures.length)
    throw new Error(`Isolated restore pre-release schema invariants failed: ${failures.join("; ")}`);
  return true;
}

export function migrationsForRestoredLedger(ledgerRows, { integratedRelease = false } = {}) {
  if (integratedRelease) return integratedMigrationPlan(ledgerRows);
  if (!VERIFIED_RESTORE_LEDGER_ROWS.includes(ledgerRows))
    throw new Error("Isolated restore migration ledger length is not a recognized release predecessor");
  return [
    ...(ledgerRows === 51 ? [[MIGRATION_0077, "0077_catalogue_inventory_reconciliation.sql"]] : []),
    ...(ledgerRows <= 52 ? [[MIGRATION_0078, "0078_inventory_history_baseline_repair.sql"]] : []),
    ...(ledgerRows <= 53 ? [[MIGRATION_0079, "0079_verified_zero_opening_counts.sql"]] : []),
    ...(ledgerRows <= 54 ? [[MIGRATION_0080, "0080_csr_delivery_closeout_accounting.sql"]] : []),
    ...(ledgerRows <= 55 ? [[MIGRATION_0081, "0081_csr_inventory_accountability.sql"]] : []),
    ...(ledgerRows <= 56 ? [
      [MIGRATION_0082, "0082_location_pickup_scheduling.sql"],
      [MIGRATION_0083, "0083_uber_quote_authoritative_settings.sql"],
    ] : []),
    ...(ledgerRows <= 58 ? FORWARD_MIGRATIONS.map(migration => [migration, `${migration.tag}.sql`]) : []),
    ...(ledgerRows <= 62 ? [[STOREFRONT_CLOSURE_MIGRATION, `${STOREFRONT_CLOSURE_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows <= 63 ? [[HOLIDAY_DECORATIONS_MIGRATION, `${HOLIDAY_DECORATIONS_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows <= 64 ? [[STAFF_SESSIONS_MIGRATION, `${STAFF_SESSIONS_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows <= 65 ? [[CUSTOMER_DEBT_MIGRATION, `${CUSTOMER_DEBT_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows <= 66 ? [[SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION, `${SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows === PRODUCTION_CURRENT_LEDGER_ROWS ? [[ZAPPY_SUPPORT_MIGRATION, `${ZAPPY_SUPPORT_MIGRATION.tag}.sql`]] : []),
    ...(ledgerRows === PRODUCTION_ZAPPY_LEDGER_ROWS ? [[CSR_CLAIM_ALERT_MIGRATION,`${CSR_CLAIM_ALERT_MIGRATION.tag}.sql`]] : []),
    ...([PRODUCTION_ZAPPY_LEDGER_ROWS,PRODUCTION_CSR_ALERT_LEDGER_ROWS].includes(ledgerRows) ? [[ZAPPY_CAMPAIGN_MIGRATION,`${ZAPPY_CAMPAIGN_MIGRATION.tag}.sql`]] : []),
  ];
}

export function selectPreservedSnapshotMetadata(candidates) {
  if (!Array.isArray(candidates))
    throw new Error("Preserved production snapshot metadata is invalid");
  const pinnedMetadataName = `${PRESERVED_SNAPSHOT.archiveName}.metadata.json`;
  const pinned = candidates.filter(({ metadataPath }) =>
    typeof metadataPath === "string" && path.basename(metadataPath) === pinnedMetadataName
  );
  if (pinned.length === 0)
    throw new Error("Pinned preserved production snapshot metadata is missing");
  if (pinned.length !== 1)
    throw new Error("Pinned preserved production snapshot metadata is not unique");
  const selected = pinned[0];
  const metadata = selected.metadata;
  const baselineMatches =
    metadata?.sourceApiRevision === PRESERVED_SNAPSHOT.sourceApiRevision &&
    metadata?.sourceApiImage === PRESERVED_SNAPSHOT.sourceApiImage &&
    metadata?.sourcePlatformRevision === PRESERVED_SNAPSHOT.sourcePlatformRevision &&
    metadata?.sourcePlatformImage === PRESERVED_SNAPSHOT.sourcePlatformImage &&
    metadata?.targetSha === PRESERVED_SNAPSHOT.targetSha &&
    metadata?.targetTree === PRESERVED_SNAPSHOT.targetTree &&
    metadata?.productionProject === PRODUCTION.project &&
    metadata?.database === PRODUCTION.database &&
    metadata?.ledgerRows === 51 &&
    typeof metadata?.ledger === "string" &&
    metadata.ledger.split("\n").length === 51 &&
    /^orders=\d+;inventory_transaction_log=\d+;inventory_reservations=\d+;inventory_balances=\d+;catalog_items=\d+;order_items=\d+$/.test(metadata?.representativeCounts ?? "") &&
    /^[a-f0-9]{64}$/.test(metadata?.archiveSha256 ?? "");
  if (!baselineMatches)
    throw new Error("Pinned preserved production snapshot does not match the approved release baseline");
  if (metadata.archiveSha256 !== PRESERVED_SNAPSHOT.archiveSha256)
    throw new Error("Pinned preserved production snapshot metadata checksum differs from the approved digest");
  return selected;
}

export function assertRelease({
  sha,
  tree,
  releaseRoot,
  archivePath,
  archiveSha256,
  baseSha = FROZEN_RELEASE.sha,
  baseTree = FROZEN_RELEASE.tree,
}) {
  if (baseSha !== FROZEN_RELEASE.sha || baseTree !== FROZEN_RELEASE.tree || !/^[a-f0-9]{40}$/.test(sha ?? "") || !/^[a-f0-9]{40}$/.test(tree ?? ""))
    throw new Error("Release identity is invalid or does not descend from the frozen forward base");
  if (sha !== APPROVED_RELEASE.sha || tree !== APPROVED_RELEASE.tree)
    throw new Error("Release identity does not match the approved immutable candidate");
  const expectedRoot = path.join(
    PRODUCTION.root,
    "releases",
    releaseIdentity.sha,
  );
  if (path.resolve(releaseRoot) !== expectedRoot)
    throw new Error(
      "Production release directory does not match the pinned release SHA",
    );
  const incomingRoot = path.join(PRODUCTION.root, "incoming") + path.sep;
  if (!path.resolve(archivePath).startsWith(incomingRoot))
    throw new Error(
      "Release archive must be in the production incoming directory",
    );
  if (!/^[a-f0-9]{64}$/.test(archiveSha256))
    throw new Error("Invalid release archive checksum");
  return true;
}

export function assertReleaseIdentityManifest(identity, expected) {
  if (identity?.baseSha !== FROZEN_RELEASE.sha || identity?.baseTree !== FROZEN_RELEASE.tree ||
      identity?.sha !== expected?.sha || identity?.tree !== expected?.tree)
    throw new Error("Packaged release commit/tree does not match the protected candidate identity");
  return true;
}

export function assertReusableReleaseIdentity(identity, expected) {
  if (
    identity?.sha !== expected?.sha ||
    identity?.tree !== expected?.tree ||
    identity?.archiveSha256 !== expected?.archiveSha256
  )
    throw new Error("Existing versioned release identity does not match this guarded deployment");
  return true;
}

export function assertReleaseArchiveEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0)
    throw new Error("Release archive is empty or invalid");
  const operationalRoots = new Set([
    "control",
    "incoming",
    "media",
    "quarantine",
    "releases",
    "shared",
  ]);
  const operationalFiles = new Set(["ssh-keyscan.err", "udo apt-get update"]);
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry || entry.startsWith("/") || entry.split("/").includes(".."))
      throw new Error("Release archive contains an unsafe path");
    const normalized = entry.replace(/\/$/, "");
    const [topLevel] = normalized.split("/");
    if (operationalRoots.has(topLevel) || operationalFiles.has(normalized) ||
        normalized === "deploy/.env" || normalized.startsWith("deploy/backups/"))
      throw new Error("Release archive contains an operational artifact path");
  }
  return true;
}

export function assertKnownNonWriterService(service, properties) {
  if (service === "myorder-ssh-guard.service") {
    const expected = {
      Id: service, ActiveState: "active", SubState: "exited", Type: "oneshot",
      FragmentPath: "/etc/systemd/system/myorder-ssh-guard.service",
    };
    for (const [key, value] of Object.entries(expected)) {
      if (properties?.[key] !== value) throw new Error(`SSH guard identity mismatch: ${key}`);
    }
    for (const key of ["DropInPaths", "User", "Group", "EnvironmentFiles", "ExecStartPre", "ExecStartPost", "ExecStop", "ExecStopPost"]) {
      if (properties?.[key]) throw new Error(`Unexpected SSH guard property: ${key}`);
    }
    if (!/^\{ path=\/usr\/sbin\/nft ; argv\[\]=\/usr\/sbin\/nft -f \/etc\/myorder-ssh-guard\.nft ;/.test(properties?.ExecStart ?? "") ||
        properties?.rulesSha256 !== "5b111498d9d31d53313e04c825fb786a3e062e40364726a87a230ad994cb5a5b") {
      throw new Error("SSH guard command or rules do not match the reviewed firewall");
    }
    return true;
  }
  if (service !== "myorder-preview.service")
    throw new Error("Service is not an approved non-writer");
  const expected = {
    Id: "myorder-preview.service",
    ActiveState: "active",
    SubState: "running",
    User: "serveradmin",
    Group: "serveradmin",
    WorkingDirectory: "/home/serveradmin/worktrees/myorder-preview",
    FragmentPath: "/etc/systemd/system/myorder-preview.service",
    EnvironmentFiles: "",
  };
  for (const [key, value] of Object.entries(expected)) {
    if ((properties?.[key] ?? "") !== value)
      throw new Error(`Known non-writer service identity mismatch: ${key}`);
  }
  if (
    !/^\{ path=\/usr\/bin\/npm ; argv\[\]=\/usr\/bin\/npm run preview -- --host 127\.0\.0\.1 --port 4173 ;/.test(
      properties?.ExecStart ?? "",
    )
  )
    throw new Error("Known non-writer service command mismatch");
  return true;
}

export function assertProductionConfig(config, expected) {
  if (config?.name !== PRODUCTION.project)
    throw new Error("Production Compose project mismatch");
  const api = config.services?.api?.environment ?? {};
  const db = config.services?.db?.environment ?? {};
  const migrationUrl = config.services?.migrate?.environment?.DATABASE_URL;
  const apiUrl = api.DATABASE_URL;
  for (const [label, raw] of [
    ["API", apiUrl],
    ["migration", migrationUrl],
  ]) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`${label} database URL is invalid`);
    }
    if (
      parsed.hostname !== "db" ||
      decodeURIComponent(parsed.pathname.slice(1)) !== PRODUCTION.database
    )
      throw new Error(
        `${label} does not target the production database service`,
      );
  }
  if (api.NODE_ENV !== "production" || db.POSTGRES_DB !== PRODUCTION.database)
    throw new Error("Production environment/database mismatch");
  if (db.POSTGRES_USER !== "alavont_user")
    throw new Error("Production PostgreSQL role mismatch");
  for (const name of [
    "DATABASE_URL",
    "CLERK_SECRET_KEY",
    "CLERK_PUBLISHABLE_KEY",
    "SESSION_SECRET",
    "SETTINGS_ENC_KEY",
    "MYORDER_OWNER_CLERK_ID",
  ]) {
    if (typeof api[name] !== "string" || api[name].trim() === "")
      throw new Error(`Required production setting is missing: ${name}`);
  }
  const platformBuildArgs = config.services?.platform?.build?.args ?? {};
  const platformClerkKey = platformBuildArgs.VITE_CLERK_PUBLISHABLE_KEY;
  const platformClerkProxy = platformBuildArgs.VITE_CLERK_PROXY_URL;
  let clerkDomain = "";
  try {
    clerkDomain = Buffer.from(api.CLERK_PUBLISHABLE_KEY.slice("pk_live_".length), "base64url")
      .toString("utf8").replace(/\$$/, "");
  } catch { /* rejected below */ }
  if (!api.CLERK_SECRET_KEY.startsWith("sk_live_") || !api.CLERK_PUBLISHABLE_KEY.startsWith("pk_live_") ||
      clerkDomain !== "clerk.myorder.fun")
    throw new Error("Production API Clerk keys must use the clerk.myorder.fun live instance");
  if (platformClerkKey !== api.CLERK_PUBLISHABLE_KEY)
    throw new Error("Production API and Platform Clerk publishable keys do not match");
  if (api.CLERK_PROXY_URL !== "https://myorder.fun/api/__clerk" ||
      platformClerkProxy !== "https://myorder.fun/api/__clerk")
    throw new Error("Production API and Platform Clerk proxy URLs must match the MyOrder proxy route");
  if (!/^user_[A-Za-z0-9_-]+$/.test(api.MYORDER_OWNER_CLERK_ID))
    throw new Error("Production owner Clerk subject is invalid");
  // Lucifer Cruz catalog sync and Woo webhooks need the external integration.
  // Per-tenant store URL, credential and webhook-secret checks still apply.
  if (api.WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED !== "true")
    throw new Error("Production WooCommerce external integration must be explicitly enabled for this release");
  if (
    api.RECEIPT_PRINT_ENABLED !== "false" ||
    api.LABEL_PRINT_ENABLED !== "false"
  )
    throw new Error("Production printing must remain disabled for this release");
  assertCsrNotificationConfig(api);
  if (!["0", "1"].includes(api.ORDER_NOTIFICATION_WORKER_ENABLED))
    throw new Error("Production order notification worker setting is invalid");
  if (api.ORDER_NOTIFICATION_WORKER_ENABLED === "1") {
    if (!/^\d+$/.test(String(api.TUYA_TENANT_ID ?? "")) || Number(api.TUYA_TENANT_ID) <= 0)
      throw new Error("Production order light tenant is invalid");
    for (const name of ["TUYA_CLIENT_ID", "TUYA_CLIENT_SECRET", "TUYA_API_BASE_URL", "TUYA_DEVICE_ID"]) {
      if (typeof api[name] !== "string" || api[name].trim() === "")
        throw new Error(`Required production order light setting is missing: ${name}`);
    }
    let tuyaUrl;
    try { tuyaUrl = new URL(api.TUYA_API_BASE_URL); }
    catch { throw new Error("Production order light API URL is invalid"); }
    if (tuyaUrl.protocol !== "https:" || tuyaUrl.pathname !== "/" || tuyaUrl.search || tuyaUrl.hash ||
        !["openapi.tuyaus.com", "openapi.tuyaeu.com", "openapi.tuyain.com", "openapi.tuyacn.com", "openapi-ueaz.tuyaus.com", "openapi-weaz.tuyaeu.com"].includes(tuyaUrl.hostname))
      throw new Error("Production order light API URL is not approved");
  }
  if (
    typeof db.POSTGRES_PASSWORD !== "string" ||
    db.POSTGRES_PASSWORD.trim() === ""
  )
    throw new Error("Production PostgreSQL password setting is missing");
  if (
    api.PAYMENT_MODE !== "disabled" ||
    [
      api.PAYPAL_ENVIRONMENT,
      api.PAYPAL_CLIENT_ID,
      api.PAYPAL_CLIENT_SECRET,
      api.PAYPAL_WEBHOOK_ID,
    ].some((value) => String(value ?? "").trim() !== "")
  ) {
    throw new Error(
      "Production PayPal deployment secrets must remain disabled; encrypted tenant settings are the only approved authority",
    );
  }
  if (
    String(api.UBER_DIRECT_DISPATCH_ENABLED ?? "false").toLowerCase() === "true"
  )
    throw new Error("Production automatic Uber dispatch must remain disabled");
  if (config.volumes?.postgres_data?.name !== "deploy_postgres_data")
    throw new Error("Production database volume mismatch");
  if (
    !(config.services.nginx.ports ?? []).some(
      (port) =>
        port === "127.0.0.1:8081:80" ||
        (port.host_ip === "127.0.0.1" &&
          String(port.published) === "8081" &&
          String(port.target) === "80"),
    )
  )
    throw new Error("Production proxy binding mismatch");
  if (
    !config.services.nginx.volumes?.some((value) =>
      typeof value === "string"
        ? value.includes("/opt/alavont/deploy/nginx/nginx.conf:/etc/nginx/nginx.conf")
        : value.source === "/opt/alavont/deploy/nginx/nginx.conf" &&
          value.target === "/etc/nginx/nginx.conf",
    )
  )
    throw new Error("Production nginx runtime configuration mount is missing");
  const networkNames = Object.values(config.networks ?? {})
    .map((network) => network.name)
    .sort();
  if (
    JSON.stringify(networkNames) !==
    JSON.stringify(["deploy_external", "deploy_internal"])
  )
    throw new Error("Production Compose network names mismatch");
  if (expected?.apiImage && config.services.api.image !== expected.apiImage)
    throw new Error("API image does not match frozen release SHA");
  if (
    expected?.platformImage &&
    config.services.platform.image !== expected.platformImage
  )
    throw new Error("Platform image does not match frozen release SHA");
  if (expected?.migrateImage && config.services.migrate.image !== expected.migrateImage)
    throw new Error("Migration image does not match frozen release SHA");
  return true;
}

function approvedImageReference(service) {
  return APPROVED_RELEASE.references[service];
}

function releaseComposeEnvironment() {
  return {
    ...process.env,
    DEPLOY_SHA: releaseIdentity.sha,
    MYORDER_API_IMAGE: approvedImageReference("api"),
    MYORDER_PLATFORM_IMAGE: approvedImageReference("platform"),
    MYORDER_MIGRATE_IMAGE: approvedImageReference("migrate"),
    WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED: "true",
  };
}

export function assertApprovedImageMetadata({ service, reference, image, manifest }) {
  const expectedReference = `ghcr.io/ldshawver/myorder-${service}@${APPROVED_RELEASE.manifests[service]}`;
  if (reference !== expectedReference)
    throw new Error(`Approved ${service} repository manifest reference does not match the frozen release`);
  if (!Array.isArray(image?.RepoDigests) || !image.RepoDigests.includes(reference))
    throw new Error(`Approved ${service} immutable digest reference is unavailable`);
  if (image.Id !== APPROVED_RELEASE.manifests[service])
    throw new Error(`Approved ${service} local image identity does not match the manifest digest`);
  if (manifest?.config?.digest !== APPROVED_RELEASE.configs[service])
    throw new Error(`Approved ${service} image config digest does not match the frozen release`);
  if (
    image.Os !== "linux" ||
    image.Architecture !== "amd64" ||
    image.Config?.Labels?.["org.opencontainers.image.revision"] !== APPROVED_RELEASE.revisions[service] ||
    image.Config?.Labels?.["com.myorder.deploy-sha"] !== APPROVED_RELEASE.revisions[service]
  )
    throw new Error(`Approved ${service} image metadata does not match the frozen release`);
  if (service==="api" && !["","0","0:0","root","root:root"].includes(image.Config?.User??""))
    throw new Error("Approved API image cannot read the protected private CA at its runtime UID");
  return true;
}

function verifyApprovedReleaseImages() {
  for (const service of ["api", "platform", "migrate"]) {
    const reference = approvedImageReference(service);
    let image;
    let manifest;
    try {
      image = JSON.parse(run("docker", ["image", "inspect", reference]))[0];
      manifest = JSON.parse(run("docker", ["manifest", "inspect", reference]));
    } catch {
      throw new Error(`Approved ${service} image is unavailable by immutable digest`);
    }
    assertApprovedImageMetadata({ service, reference, image, manifest });
  }
  return true;
}

/** Sequential deployment state machine. Each action is awaited; any failure prevents all later actions. */
export async function executeProductionSequence(actions) {
  for (const name of PRODUCTION_STEPS) {
    if (typeof actions[name] !== "function")
      throw new Error(`Missing production deployment action: ${name}`);
    console.log(`production step start=${name}`);
    await actions[name]();
    console.log(`production step complete=${name}`);
  }
}

export function mayRestoreRollbackApi({ apiStopAttempted, migrationStarted, replacementStarted = false }) {
  return apiStopAttempted === true && migrationStarted === false && replacementStarted === false;
}

export function decryptProductionPayPalSettings(ciphertext, rawKey) {
  if (typeof ciphertext !== "string" || !ciphertext.startsWith("enc:v1:"))
    throw new Error("Production PayPal settings are not stored in the approved encrypted envelope");
  if (typeof rawKey !== "string" || rawKey.trim() === "")
    throw new Error("Production settings encryption key is unavailable");
  let key;
  if (/^[0-9a-fA-F]{64}$/.test(rawKey)) key = Buffer.from(rawKey, "hex");
  else {
    const decoded = Buffer.from(rawKey, "base64");
    key = decoded.length === 32
      ? decoded
      : scryptSync(rawKey, "orderflow-settings-enc-v1", 32);
  }
  const payload = Buffer.from(ciphertext.slice("enc:v1:".length), "base64");
  if (payload.length < 29)
    throw new Error("Production PayPal encrypted settings payload is invalid");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(0, 12));
    decipher.setAuthTag(payload.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(payload.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plaintext);
  } catch {
    throw new Error("Production PayPal settings cannot be decrypted and validated");
  }
}

export function assertProductionPayPalConfiguration(records) {
  if (!Array.isArray(records) || records.length === 0)
    throw new Error("Production PayPal readiness has no configured tenant");
  const tenantIds = new Set();
  for (const record of records) {
    if (!Number.isSafeInteger(record?.tenantId) || record.tenantId <= 0 || tenantIds.has(record.tenantId))
      throw new Error("Production PayPal readiness tenant identity is invalid");
    tenantIds.add(record.tenantId);
    if (record.paypalEnabled !== true)
      throw new Error("Production PayPal configuration is not enabled for its tenant");
    const config = record.config;
    const keys = config && typeof config === "object" && !Array.isArray(config)
      ? Object.keys(config).sort()
      : [];
    if (JSON.stringify(keys) !== JSON.stringify(["clientId", "clientSecret", "enabled", "environment", "version", "webhookId"]))
      throw new Error("Production PayPal decrypted settings schema is invalid");
    if (config.version !== 1 || config.enabled !== true || config.environment !== "live")
      throw new Error("Production PayPal must use an enabled v1 live configuration");
    for (const [name, maximum] of [["clientId", 300], ["clientSecret", 4096], ["webhookId", 300]]) {
      if (typeof config[name] !== "string" || config[name].trim() === "" || config[name].length > maximum)
        throw new Error(`Production PayPal ${name} is missing or invalid`);
    }
  }
  return true;
}

export function assertProductionPayPalReadiness(records) {
  assertProductionPayPalConfiguration(records);
  if (records.some(record => record.connectionReady !== true))
    throw new Error("Production PayPal requires a successful live connection test after its latest configuration change and within 24 hours");
  return true;
}

/** Auth-only provider proof, equivalent to the administrator's Test Connection.
 * Never exposes the access token, credentials, or untrusted provider response.
 */
export async function verifyLivePayPalToken(config, fetchImpl = fetch) {
  try {
    const auth = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
    const response = await fetchImpl("https://api-m.paypal.com/v1/oauth2/token", {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || !response.body) throw new Error("invalid response");
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > 65536) throw new Error("response too large");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof body?.access_token !== "string" || !body.access_token.trim()
      || (body.expires_in !== undefined && (!Number.isInteger(body.expires_in) || body.expires_in <= 0 || body.expires_in > 86400)))
      throw new Error("invalid token");
  } catch {
    throw new Error("Production PayPal live connection test failed");
  }
}

/** A fresh provider test can replace an expired UI test only for the exact
 * unchanged tenant configuration. All other readiness gates remain strict.
 */
export async function verifyFreshProductionPayPalReadiness(records, reload, fetchImpl = fetch) {
  assertProductionPayPalConfiguration(records);
  const stale = records.filter(record => record.connectionReady !== true);
  for (const record of stale) await verifyLivePayPalToken(record.config, fetchImpl);
  if (stale.length) {
    const current = await reload();
    assertProductionPayPalConfiguration(current);
    if (records.length !== current.length || records.some((record, index) => {
      const next = current[index];
      return record.tenantId !== next.tenantId || record.paypalEnabled !== next.paypalEnabled
        || record.ciphertext !== next.ciphertext || record.configurationChangedAt !== next.configurationChangedAt
        || JSON.stringify(record.config) !== JSON.stringify(next.config);
    })) throw new Error("Production PayPal configuration changed during live connection test");
    const testedIds = new Set(stale.map(record => record.tenantId));
    assertProductionPayPalReadiness(current.map(record => ({
      ...record,
      connectionReady: record.connectionReady === true || testedIds.has(record.tenantId),
    })));
    return stale.map(record => record.tenantId);
  }
  assertProductionPayPalReadiness(records);
  return [];
}

export function assertPublicCatalogSmokePayload(payload, expectedTotal) {
  const items = payload?.items;
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    !Number.isSafeInteger(payload?.total) ||
    payload.total < items.length
  )
    throw new Error("Production Lucifer public catalogue returned no items");
  if (expectedTotal !== undefined && payload.total !== expectedTotal)
    throw new Error("Production public catalogue total differs from the database sale-eligibility projection");
  return items.length;
}

export function assertPlatformSmokeDocument(response, body, label) {
  if (!response?.ok || !String(response.headers?.get?.("content-type") ?? "").includes("text/html") ||
      !body.includes('id="root"'))
    throw new Error(`Production ${label} page smoke test failed`);
  return response.status;
}

export function requestLoopbackJsonWithHost(
  url,
  host,
  timeoutMs = 10_000,
  requestImpl = httpRequest,
) {
  const target = new URL(url);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1")
    throw new Error("Production smoke request must use the IPv4 loopback interface");
  if (host !== "myorder.fun")
    throw new Error("Production smoke request host must be myorder.fun");

  return new Promise((resolve, reject) => {
    const request = requestImpl(
      target,
      { headers: { host } },
      (response) => {
        let rawBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          rawBody += chunk;
          if (rawBody.length > 1_000_000)
            request.destroy(new Error("Production smoke response exceeded the size limit"));
        });
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          let body = {};
          try {
            body = JSON.parse(rawBody);
          } catch {
            // The caller's existing response-contract guard will reject this.
          }
          resolve({ ok: status >= 200 && status < 300, status, body });
        });
      },
    );
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error("Production smoke request timed out")),
    );
    request.on("error", reject);
    request.end();
  });
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${path.basename(command)} failed with status ${result.status}`,
    );
  return result.stdout ?? "";
}

function classifySmokeDockerStderr(stderr) {
  const value = String(stderr ?? "");
  if (!value.trim()) return "stderr-empty";
  if (/no such container/i.test(value)) return "container-not-found";
  if (/container .* is not running/i.test(value))
    return "container-not-running";
  if (/no such service/i.test(value)) return "compose-service-not-found";
  if (
    /cannot connect to the docker daemon|docker daemon is not running/i.test(
      value,
    )
  )
    return "docker-daemon-unavailable";
  if (/permission denied/i.test(value)) return "permission-denied";
  if (/connection refused|connection reset/i.test(value))
    return "connection-failure";
  if (/syntax error|\bERROR:/i.test(value)) return "database-command-rejected";
  return "stderr-redacted";
}

export function formatSmokeDockerFailure(label, result) {
  if (!Object.values(PRODUCTION_SMOKE_DOCKER_CHECKS).includes(label))
    throw new Error("Unknown production smoke Docker check label");
  const exit = Number.isInteger(result?.status)
    ? String(result.status)
    : "unavailable";
  const signal = /^[A-Z0-9]+$/.test(String(result?.signal ?? ""))
    ? String(result.signal)
    : "none";
  const errorCode = /^[A-Z0-9_]+$/.test(String(result?.error?.code ?? ""))
    ? String(result.error.code)
    : "none";
  const stderrClass = classifySmokeDockerStderr(result?.stderr);
  return `${label} failed (exit=${exit} signal=${signal} error_code=${errorCode} context=${stderrClass})`;
}

export function runSmokeDockerCheck(
  label,
  args,
  options = {},
  spawn = spawnSync,
) {
  const result = spawn("docker", args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0)
    throw new Error(formatSmokeDockerFailure(label, result));
  return result.stdout ?? "";
}

export function readSmokeComposeServiceInventory(compose, spawn = spawnSync) {
  return runSmokeDockerCheck(
    PRODUCTION_SMOKE_DOCKER_CHECKS.composeServiceInventory,
    [...compose.args, "ps", "--format", "json"],
    { env: releaseComposeEnvironment() },
    spawn,
  );
}

export function readSmokeRecentServiceLogs(compose, spawn = spawnSync) {
  return runSmokeDockerCheck(
    PRODUCTION_SMOKE_DOCKER_CHECKS.recentServiceLogReview,
    [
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
    ],
    { env: releaseComposeEnvironment() },
    spawn,
  );
}

function sha256File(filename) {
  const hash = createHash("sha256");
  const input = createReadStream(filename);
  return new Promise((resolve, reject) => {
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

function assertRealFilesystemPath(filename, expectedType) {
  const absolute = path.resolve(filename);
  const root = path.parse(absolute).root;
  const segments = path
    .relative(root, absolute)
    .split(path.sep)
    .filter(Boolean);
  let current = root;
  for (let index = 0; index < segments.length; index++) {
    current = path.join(current, segments[index]);
    const info = lstatSync(current);
    if (info.isSymbolicLink())
      throw new Error(`Deployment path contains a symlink: ${current}`);
    if (index < segments.length - 1 && !info.isDirectory())
      throw new Error(`Deployment path parent is not a directory: ${current}`);
  }
  const leaf = lstatSync(absolute);
  if (expectedType === "directory" && !leaf.isDirectory())
    throw new Error(`Deployment path is not a directory: ${absolute}`);
  if (expectedType === "file" && !leaf.isFile())
    throw new Error(`Deployment path is not a regular file: ${absolute}`);
  if (realpathSync(absolute) !== absolute)
    throw new Error(
      `Deployment path does not resolve to its pinned location: ${absolute}`,
    );
  return absolute;
}

function assertProductionFilesystemLayout({
  controlRoot,
  envFile,
  overlayFile,
  archivePath,
  toolingSha,
}) {
  assertRealFilesystemPath(PRODUCTION.root, "directory");
  for (const directory of ["incoming", "releases", "control", "shared"])
    assertRealFilesystemPath(
      path.join(PRODUCTION.root, directory),
      "directory",
    );
  if (controlRoot !== path.join(PRODUCTION.root, "control", toolingSha))
    throw new Error(
      "Deployment controller is outside its versioned production control directory",
    );
  assertRealFilesystemPath(controlRoot, "directory");
  assertRealFilesystemPath(envFile, "file");
  assertRealFilesystemPath(overlayFile, "file");
  assertRealFilesystemPath(archivePath, "file");
}

function composeArgs(releaseRoot, envFile, overlayFile) {
  return [
    "compose",
    "--project-name",
    PRODUCTION.project,
    "--env-file",
    envFile,
    "--file",
    path.join(releaseRoot, "deploy/docker-compose.yml"),
    "--file",
    overlayFile,
  ];
}

function validateComposeRuntimeConfig(releaseRoot, envFile, overlayFile) {
  const args = composeArgs(releaseRoot, envFile, overlayFile);
  const output = run("docker", [...args, "config", "--format", "json"], {
    env: releaseComposeEnvironment(),
  });
  const config = JSON.parse(output);
  if (config.services?.api?.environment?.STAFF_SESSION_LOCK_ENABLED !== "true")
    throw new Error("The approved release requires staff session enforcement in production");
  assertProductionConfig(config, {
    apiImage: approvedImageReference("api"),
    platformImage: approvedImageReference("platform"),
    migrateImage: approvedImageReference("migrate"),
  });
  if (
    config.services.api.volumes?.some((value) =>
      (typeof value === "string"
        ? value.split(":")[0]
        : value.source
      )?.startsWith("/opt/alavont/releases/"),
    )
  )
    throw new Error(
      "Application writable data cannot be mounted from a disposable release directory",
    );
  if (
    !config.services.api.volumes?.some((value) =>
      typeof value === "string"
        ? value.includes(
            "/opt/alavont/shared/print-assets:/var/lib/myorder/print-assets",
          )
        : value.source === "/opt/alavont/shared/print-assets" &&
          value.target === "/var/lib/myorder/print-assets",
    )
  )
    throw new Error("Persistent print asset mount is missing");
  return { args, config, releaseRoot };
}

function query(compose, sql, env = {}, smokeDockerCheck) {
  const args = [
    ...compose.args,
    "exec",
    "-T",
    "db",
    "psql",
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    String(compose.config.services.db.environment.POSTGRES_USER),
    "-d",
    PRODUCTION.database,
    "-Atc",
    sql,
  ];
  const options = {
    env: { ...process.env, DEPLOY_SHA: releaseIdentity.sha, ...env },
  };
  return (
    smokeDockerCheck
      ? runSmokeDockerCheck(smokeDockerCheck, args, options)
      : run("docker", args, options)
  ).trim();
}

export function sameWriterInventory(left, right) {
  if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size)
    return false;
  const stableIdentity = (inventory) =>
    [...inventory.entries()]
      .map(([service, container]) => [
        service,
        container.id,
        container.image,
        container.imageId,
        container.revision,
      ])
      .sort(([leftService], [rightService]) =>
        leftService.localeCompare(rightService),
      );
  return (
    JSON.stringify(stableIdentity(left)) ===
    JSON.stringify(stableIdentity(right))
  );
}

// Both new CSR claim channels are explicitly approved for this candidate.
// Configuration is independently validated without revealing provider secrets.
export function assertCsrNotificationConfig(api, { requireActivation = false } = {}) {
  if (!["true", "false"].includes(api.SMS_ENABLED) || !["true", "false"].includes(api.PUSH_ENABLED))
    throw new Error("CSR push and SMS flags must be explicit");
  if (requireActivation && (api.SMS_ENABLED !== "true" || api.PUSH_ENABLED !== "true" || api.ORDER_NOTIFICATION_WORKER_ENABLED !== "1"))
    throw new Error("Approved combined release requires active CSR push and SMS escalation");
  if (api.PUSH_ENABLED === "true") {
    try {
      if (api.ORDER_NOTIFICATION_WORKER_ENABLED !== "1") throw new Error("worker disabled");
      const privateKey = Buffer.from(api.VAPID_PRIVATE_KEY ?? "", "base64url");
      const publicKey = Buffer.from(api.VAPID_PUBLIC_KEY ?? "", "base64url");
      if (privateKey.length !== 32 || publicKey.length !== 65 ||
          privateKey.toString("base64url") !== api.VAPID_PRIVATE_KEY ||
          publicKey.toString("base64url") !== api.VAPID_PUBLIC_KEY)
        throw new Error("invalid keys");
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(privateKey);
      if (!ecdh.getPublicKey().equals(publicKey)) throw new Error("key mismatch");
      const subject = api.VAPID_SUBJECT ?? "";
      if (!/^mailto:[^@\s]+@myorder\.fun$/i.test(subject) && subject !== "https://myorder.fun")
        throw new Error("invalid subject");
    } catch {
      throw new Error("Production CSR push VAPID configuration is incomplete or invalid");
    }
  }
  if (api.SMS_ENABLED === "true" && (
    api.ORDER_NOTIFICATION_WORKER_ENABLED !== "1" ||
    !/^AC[a-fA-F0-9]{32}$/.test(api.TWILIO_ACCOUNT_SID ?? "") ||
    !/^[a-fA-F0-9]{32}$/.test(api.TWILIO_AUTH_TOKEN ?? "") ||
    !/^\+[1-9][0-9]{7,14}$/.test(api.TWILIO_PHONE_NUMBER ?? "")
  )) throw new Error("Production CSR SMS configuration is incomplete or invalid");
  return true;
}

export async function verifyCsrSmsProviderReadiness(api, fetchImpl = fetch) {
  assertCsrNotificationConfig(api);
  if (api.SMS_ENABLED !== "true") return false;
  const account = api.TWILIO_ACCOUNT_SID;
  const origin = "https://api.twilio.com";
  const path = "/2010-04-01/Accounts/" + account;
  const authorization = "Basic " + Buffer.from(account + ":" + api.TWILIO_AUTH_TOKEN).toString("base64");
  async function read(url) {
    const response = await fetchImpl(url, {
      method: "GET", redirect: "error", headers: { Authorization: authorization },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || !response.body) throw new Error("invalid response");
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > 65536) throw new Error("response too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  try {
    const current = await read(origin + path + ".json");
    if (current.sid !== account || current.status !== "active" || current.type !== "Full") throw new Error("account unavailable");
    const numbers = await read(origin + path + "/IncomingPhoneNumbers.json?" +
      new URLSearchParams({PhoneNumber: api.TWILIO_PHONE_NUMBER, PageSize: "20"}));
    if (!Array.isArray(numbers.incoming_phone_numbers) || !numbers.incoming_phone_numbers.some(number =>
      number.account_sid === account && number.phone_number === api.TWILIO_PHONE_NUMBER && number.capabilities?.sms === true
    )) throw new Error("sender unavailable");
  } catch {
    // Never reveal credentials, phone numbers, or provider response bodies.
    throw new Error("Production CSR SMS provider account/sender readiness was not verified");
  }
  return true;
}

export function assertLegacySmsRollbackBoundary({ workerEnabled, smsEnabledTenantCount, candidateSmsEnabled, ledgerRows, newClaimJobs, willRun = true }) {
  if (!["0","1"].includes(workerEnabled) || !Number.isSafeInteger(smsEnabledTenantCount) || smsEnabledTenantCount < 0 ||
      ![72,73,74].includes(ledgerRows) || !Number.isSafeInteger(newClaimJobs) || newClaimJobs < 0)
    throw new Error("Cannot verify original notification worker/legacy SMS state for rollback");
  if (workerEnabled === "1" && smsEnabledTenantCount !== 0 && candidateSmsEnabled !== "true")
    throw new Error("Candidate would disable active tenant SMS escalation");
  if (workerEnabled === "1" && willRun && (ledgerRows !== 72 || newClaimJobs !== 0))
    throw new Error("Old notification worker must not restart after claim migration or escalation activation");
  return true;
}

// This no-migration payment candidate and its exact rollback baseline both
// understand migration 0098/0099 and active claim escalation. Preserve the
// effective runtime configuration instead of treating that baseline as the
// pre-0098 legacy notification worker.
// This separately approved immutable tooling revision activates only the
// private ADI gateway. The previous baseline remains intentionally disabled.
export const APPROVED_ZAPPY_AI_MODE="private";
export const ZAPPY_PRIVATE_BASE="https://100.106.162.47:9443/v1";
export const ZAPPY_PRIVATE_MODEL="adi-myorder";
export const ZAPPY_CA_HOST="/home/serveradmin/.myorder-secrets/zappy-staging.crt";
export const ZAPPY_CA_CONTAINER="/run/secrets/zappy-adi-ca.crt";
export const ZAPPY_CA_FINGERPRINT="4A:83:31:FB:4B:DC:35:5C:BC:AE:C9:91:6D:C8:31:BD:8F:D9:C0:F1:67:90:8A:81:06:4F:C9:CF:77:12:D1:31";
export function assertZappyAiExplicitlyDisabled(api) {
  if (["ZAPPY_AI_BASE_URL","ZAPPY_AI_MODEL","ZAPPY_AI_API_KEY"].some(name=>String(api[name]??"").trim()!=="") ||
      api.NODE_TLS_REJECT_UNAUTHORIZED==="0")
    throw new Error("Original runtime must remain Zappy AI disabled; unapproved/partial AI or insecure TLS configuration");
  return true;
}

export function assertZappyPrivateEnvironment(api) {
  if (APPROVED_ZAPPY_AI_MODE!=="private" || api.ZAPPY_AI_BASE_URL!==ZAPPY_PRIVATE_BASE ||
      api.ZAPPY_AI_MODEL!==ZAPPY_PRIVATE_MODEL || !/^[A-Za-z0-9._~+/=:-]{20,4096}$/.test(api.ZAPPY_AI_API_KEY??"") ||
      api.NODE_EXTRA_CA_CERTS!==ZAPPY_CA_CONTAINER || api.NODE_TLS_REJECT_UNAUTHORIZED==="0")
    throw new Error("Approved private Zappy configuration is missing, partial or insecure");
  return true;
}

export function assertZappyPrivateComposeConfig(config) {
  const api=config.services?.api;
  assertZappyPrivateEnvironment(api?.environment??{});
  const mounts=(api.volumes??[]).filter(value=>typeof value==="object" && value.target===ZAPPY_CA_CONTAINER);
  if (mounts.length!==1 || mounts[0].type!=="bind" || mounts[0].source!==ZAPPY_CA_HOST ||
      mounts[0].read_only!==true || mounts[0].bind?.create_host_path!==false)
    throw new Error("Approved private Zappy CA bind must be exact, read-only, and cannot create host paths");
  return true;
}

export function loadVerifiedZappyCa() {
  assertRealFilesystemPath(ZAPPY_CA_HOST,"file");
  const info=statSync(ZAPPY_CA_HOST);
  const directory=statSync(path.dirname(ZAPPY_CA_HOST));
  if ((info.mode&0o777)!==0o600 || info.nlink!==1 || info.uid!==process.getuid() ||
      (directory.mode&0o777)!==0o700 || directory.uid!==process.getuid())
    throw new Error("Approved private Zappy CA owner or mode is invalid");
  const ca=readFileSync(ZAPPY_CA_HOST);
  let certificate;
  try {certificate=new X509Certificate(ca);} catch {throw new Error("Approved private Zappy CA is invalid");}
  const now=Date.now();
  if (certificate.fingerprint256!==ZAPPY_CA_FINGERPRINT || certificate.checkIP("100.106.162.47")!=="100.106.162.47" ||
      Date.parse(certificate.validFrom)>now || Date.parse(certificate.validTo)<=now)
    throw new Error("Approved private Zappy CA fingerprint, IP identity or validity mismatch");
  return ca;
}

// A resumed TLS session can omit the peer certificate object even when the
// TLS socket is valid. Force a fresh handshake for every pin-checked probe.
export function requestZappyModels(ca, apiKey, request=httpsRequest) {
  return new Promise((resolve,reject)=>{
    const req=request(ZAPPY_PRIVATE_BASE+"/models",{method:"GET",ca,rejectUnauthorized:true,agent:false,
      headers:{"Accept":"application/json",...(apiKey?{Authorization:"Bearer "+apiKey}:{})}},response=>{
      try {
        if (response.socket?.authorized!==true || response.socket.getPeerCertificate()?.fingerprint256!==ZAPPY_CA_FINGERPRINT) {
          response.destroy(); reject(new Error("peer verification failed"));return;
        }
        const chunks=[];let size=0;
        response.on("data",data=>{size+=data.length;if(size>65536){response.destroy();reject(new Error("response too large"));}else chunks.push(data);});
        response.on("error",reject);
        response.on("end",()=>{try{resolve({status:response.statusCode,body:response.statusCode===200?JSON.parse(Buffer.concat(chunks).toString("utf8")):null});}catch{reject(new Error("invalid model response"));}});
      } catch {reject(new Error("private TLS verification failed"));}
    });
    req.on("error",reject);req.setTimeout(10000,()=>req.destroy(new Error("timeout")));req.end();
  });
}
export async function verifyZappyPrivateGateway(config,{readCa=loadVerifiedZappyCa,probe=requestZappyModels}={}) {
  assertZappyPrivateComposeConfig(config);
  const api=config.services.api.environment;
  try {
    const ca=readCa();
    const unauthorized=await probe(ca,undefined);
    if (unauthorized.status!==401) throw new Error("anonymous gateway access");
    const authenticated=await probe(ca,api.ZAPPY_AI_API_KEY);
    if (authenticated.status!==200 || !Array.isArray(authenticated.body?.data) ||
        !authenticated.body.data.some(model=>model.id===ZAPPY_PRIVATE_MODEL))
      throw new Error("private model unavailable");
  } catch {throw new Error("Approved private Zappy TLS/auth/model readiness was not verified");}
  return true;
}

/** The newly started exact image must itself trust the read-only CA and use
 * the intended private gateway. No customer data or completions are sent. */
export function verifyZappyPrivateRuntime(compose,{spawn=spawnSync}={}) {
  const script=`(async()=>{const e=process.env; if(e.ZAPPY_AI_BASE_URL!==${JSON.stringify(ZAPPY_PRIVATE_BASE)}||e.ZAPPY_AI_MODEL!==${JSON.stringify(ZAPPY_PRIVATE_MODEL)}||e.NODE_EXTRA_CA_CERTS!==${JSON.stringify(ZAPPY_CA_CONTAINER)}||e.NODE_TLS_REJECT_UNAUTHORIZED==='0'||!e.ZAPPY_AI_API_KEY)process.exit(1);
    const fs=await import('node:fs');const {X509Certificate}=await import('node:crypto');
    const cert=new X509Certificate(fs.readFileSync(e.NODE_EXTRA_CA_CERTS));
    if(cert.fingerprint256!==${JSON.stringify(ZAPPY_CA_FINGERPRINT)}||cert.checkIP('100.106.162.47')!=='100.106.162.47')process.exit(1);
    const result=await fetch(e.ZAPPY_AI_BASE_URL+'/models',{method:'GET',headers:{Authorization:'Bearer '+e.ZAPPY_AI_API_KEY},redirect:'error',signal:AbortSignal.timeout(10000)});
    if(result.status!==200||!result.body)process.exit(1);const chunks=[];let size=0;
    for await(const chunk of result.body){size+=chunk.byteLength;if(size>65536)process.exit(1);chunks.push(chunk);}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!Array.isArray(data.data)||!data.data.some(m=>m.id===e.ZAPPY_AI_MODEL))process.exit(1);
  })().catch(()=>process.exit(1));`;
  const result=spawn("docker",[...compose.args,"exec","-T","api","node","-e",script],{timeout:15000,encoding:"utf8",env:releaseComposeEnvironment()});
  if(result.error||result.status!==0)throw new Error("Exact private Zappy runtime TLS/auth/model readiness not verified");
  return true;
}

export function assertPaymentReleaseNotificationContinuity(runtime, candidate) {
  assertCsrNotificationConfig(runtime, {requireActivation:true});
  assertCsrNotificationConfig(candidate, {requireActivation:true});
  for (const name of ["PUSH_ENABLED","SMS_ENABLED","ORDER_NOTIFICATION_WORKER_ENABLED","TWILIO_ACCOUNT_SID","TWILIO_AUTH_TOKEN","TWILIO_PHONE_NUMBER","VAPID_PUBLIC_KEY","VAPID_PRIVATE_KEY","VAPID_SUBJECT",
    "TUYA_TENANT_ID","TUYA_CLIENT_ID","TUYA_CLIENT_SECRET","TUYA_API_BASE_URL","TUYA_DEVICE_ID"]) {
    if ((runtime[name] ?? "") !== (candidate[name] ?? ""))
      throw new Error("Runtime notification configuration differs from validated payment candidate");
  }
  return true;
}

export function assertActivePrivateRuntimeContinuity(runtime, candidate, mounts) {
  assertZappyPrivateEnvironment(runtime);
  assertZappyPrivateEnvironment(candidate);
  const caMounts=(mounts??[]).filter(mount=>mount.Destination===ZAPPY_CA_CONTAINER);
  if (caMounts.length!==1 || caMounts[0].Type!=="bind" || caMounts[0].Source!==ZAPPY_CA_HOST || caMounts[0].RW!==false)
    throw new Error("Existing active private Zappy runtime CA mount mismatch");
  for (const name of ["ZAPPY_AI_BASE_URL","ZAPPY_AI_MODEL","ZAPPY_AI_API_KEY","NODE_EXTRA_CA_CERTS"])
    if(runtime[name]!==candidate[name])throw new Error("Existing active private Zappy runtime configuration changed");
  return assertPaymentReleaseNotificationContinuity(runtime,candidate);
}

function assertLiveApiNotificationRollback(compose, container) {
  const env=Object.fromEntries((container.Config?.Env??[]).map(item=>{
    const pos=item.indexOf("=");return [item.slice(0,pos),item.slice(pos+1)];
  }));
  return assertActivePrivateRuntimeContinuity(env,compose.config.services.api.environment,container.Mounts);
}

export const DIGITAL_CHECKOUT_DOWNGRADE_GUARD_SHA256 = "172ca865c0eb6fba2bbc01f74e0f07d42a87db9dde6db3bb87f8088466c25927";

/** Use the exact reviewed candidate script, not a weaker equivalent query. */
export function loadDigitalCheckoutDowngradeGuard(releaseRoot) {
  const sourcePath = path.join(releaseRoot, "scripts/release/assert-digital-checkout-downgrade-safe.sql");
  assertRealFilesystemPath(sourcePath, "file");
  const source = readFileSync(sourcePath);
  if (createHash("sha256").update(source).digest("hex") !== DIGITAL_CHECKOUT_DOWNGRADE_GUARD_SHA256)
    throw new Error("Reviewed digital checkout downgrade guard checksum mismatch");
  return source;
}

export function integratedRollbackDisposition({apiStopAttempted,migrationStarted,replacementStarted,migrationBoundaryRows,priorIsBaseline,priorIsApproved}) {
  if (!mayRestoreRollbackApi({apiStopAttempted,migrationStarted,replacementStarted})) return "forward-only";
  if (priorIsBaseline===true && !priorIsApproved && migrationBoundaryRows===74) return "restore-original-baseline";
  if (priorIsApproved===true && !priorIsBaseline && migrationBoundaryRows===76) return "restore-exact-approved";
  return "forward-only";
}

export function assertNoMigrationPrivateAdminRelease(boundary) {
  if (boundary?.rows!==76 || boundary?.state!=="applied")
    throw new Error("Private admin release requires exact already-applied 76-row lineage; no migrations permitted");
  return true;
}

export function noMigrationPrivateRollbackDisposition({apiStopAttempted,migrationStarted,replacementStarted,migrationBoundaryRows,priorIsBaseline,priorIsApproved}) {
  if (!mayRestoreRollbackApi({apiStopAttempted,migrationStarted,replacementStarted}) || migrationBoundaryRows!==76) return "forward-only";
  if(priorIsBaseline===true && !priorIsApproved)return "restore-original-baseline";
  if(priorIsApproved===true && !priorIsBaseline)return "restore-exact-approved";
  return "forward-only";
}

export function assertNoPaymentReleaseMigration(migrationState) {
  if (migrationState !== "applied")
    throw new Error("Payment release requires the complete exact 74-row ledger; no migrations permitted");
  return true;
}

/** Execute immediately before restoring an unreviewed-v1 writer.
 * Caller must prove all database writers and ingress are stopped; never
 * automatically cancel attempts, change payment state or release holds. */
export function verifyDigitalCheckoutDowngradeBeforeRestart(compose, containerBaseline, {
  verifyInventory = verifyWriterSet, verifyStopped = stopAndVerifyWriters, spawn = spawnSync,
} = {}) {
  if (!sameWriterInventory(verifyInventory(compose), containerBaseline))
    throw new Error("Production writer inventory changed before legacy restart");
  verifyStopped(compose, containerBaseline);
  const source = loadDigitalCheckoutDowngradeGuard(compose.releaseRoot);
  const result = spawn("docker", [
    ...compose.args, "exec", "-T", "db", "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", String(compose.config.services.db.environment.POSTGRES_USER), "-d", PRODUCTION.database, "-f", "-",
  ], { input: source, env: releaseComposeEnvironment(), timeout: 30000, encoding:"utf8" });
  if (result.error || result.status !== 0) {
    // The SQL's only custom error is an aggregate count; other SQL errors
    // can contain private values. Do not surface any raw output.
    if (typeof result.stderr === "string" && /DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED: \d+ unresolved reviewed attempts; \d+ unresolved credit holds/.test(result.stderr))
      throw new Error("DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED: unresolved reviewed attempts or credit holds; no legacy writer restarted");
    throw new Error("Digital checkout downgrade guard could not be verified; no legacy writer restarted");
  }
  return true;
}

function verifyWriterSet(compose) {
  const rows = run("docker", [
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=com.docker.compose.project=${PRODUCTION.project}`,
  ])
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const observed = [];
  const idsByService = new Map();
  for (const id of rows) {
    const inspected = JSON.parse(run("docker", ["inspect", id]));
    const container = inspected[0];
    const labels = container.Config.Labels ?? {};
    if (labels["com.docker.compose.project"] !== PRODUCTION.project) continue;
    const service = labels["com.docker.compose.service"];
    observed.push(service);
    idsByService.set(service, {
      id,
      restartCount: container.RestartCount,
      oomKilled: container.State?.OOMKilled,
      running: container.State?.Running,
      image: container.Config?.Image,
      imageId: container.Image,
      revision: labels["org.opencontainers.image.revision"],
    });
  }
  const expected = ["api", "db", "migrate", "nginx", "platform"].sort();
  if (JSON.stringify(observed.sort()) !== JSON.stringify(expected))
    throw new Error(
      `Unexpected production project services; expected ${expected.join(",")}`,
    );
  const api = idsByService.get("api");
  const apiIsBaseline =
    api?.imageId === PRODUCTION_BASELINE.apiImage &&
    api?.revision === PRODUCTION_BASELINE.apiRevision &&
    api?.image === PRODUCTION_BASELINE.apiReference;
  const apiIsApproved =
    api?.imageId === APPROVED_RELEASE.manifests.api &&
    api?.revision === APPROVED_RELEASE.revisions.api &&
    api?.image === approvedImageReference("api");
  if (!apiIsBaseline && !apiIsApproved)
    throw new Error("Current production API is not the exact recorded rollback or approved image");
  const notificationRuntime=JSON.parse(run("docker",["inspect",api.id]))[0];
  assertLiveApiNotificationRollback(compose,notificationRuntime);
  const platform = idsByService.get("platform");
  const platformIsBaseline =
    platform?.imageId === PRODUCTION_BASELINE.platformImage &&
    platform?.revision === PRODUCTION_BASELINE.platformRevision &&
    platform?.image === PRODUCTION_BASELINE.platformReference;
  const platformIsApproved =
    platform?.imageId === APPROVED_RELEASE.manifests.platform &&
    platform?.revision === APPROVED_RELEASE.revisions.platform &&
    platform?.image === approvedImageReference("platform");
  if (!platformIsBaseline && !platformIsApproved)
    throw new Error("Current production Platform is neither the recorded rollback image nor the exact approved release image");
  const nginx = idsByService.get("nginx");
  if (
    nginx?.imageId !== PRODUCTION_BASELINE.nginxImage ||
    nginx?.image !== PRODUCTION_BASELINE.nginxReference
  )
    throw new Error("Current production nginx is not the exact recorded live baseline image");
  const database = idsByService.get("db");
  if (
    database?.imageId !== PRODUCTION_BASELINE.databaseImage ||
    database?.image !== PRODUCTION_BASELINE.databaseReference
  )
    throw new Error("Current production database is not the exact recorded live baseline image");
  if (idsByService.get("migrate")?.running)
    throw new Error("A production migration container is already running");
  for (const id of run("docker", ["ps", "--all", "--quiet"])
    .trim()
    .split(/\s+/)
    .filter(Boolean)) {
    const inspected = JSON.parse(run("docker", ["inspect", id]))[0];
    const container = inspected.Config ?? {};
    const env = Object.fromEntries(
      (container.Env ?? []).map((item) => {
        const pos = item.indexOf("=");
        return [item.slice(0, pos), item.slice(pos + 1)];
      }),
    );
    const rawUrl = env.DATABASE_URL;
    if (!rawUrl) continue;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    const networkNames = Object.keys(inspected.NetworkSettings?.Networks ?? {});
    const targetDb = decodeURIComponent(parsed.pathname.slice(1));
    const project = container.Labels?.["com.docker.compose.project"];
    const service = container.Labels?.["com.docker.compose.service"];
    if (
      targetDb === PRODUCTION.database &&
      parsed.hostname === "db" &&
      networkNames.includes("deploy_internal") &&
      !(project === PRODUCTION.project && ["api", "migrate"].includes(service))
    ) {
      throw new Error(
        `Unapproved database writer container is attached to production: ${container.Name ?? "unknown"}`,
      );
    }
    if (
      targetDb === PRODUCTION.database &&
      parsed.hostname === "db" &&
      networkNames.includes("deploy_internal") &&
      project === PRODUCTION.project &&
      service === "migrate" &&
      inspected.State?.Running
    )
      throw new Error("A production migration container is already running");
  }
  const externalWriterCandidates = run(
    "sh",
    [
      "-lc",
      "systemctl list-units --all --type=service --no-legend --plain | awk 'tolower($0) ~ /(myorder|alavont).*active/ {print $1}'; systemctl list-timers --all --no-legend --plain | awk 'tolower($0) ~ /(myorder|alavont)/ {print $1}'; grep -RIlE '/opt/alavont|myorder|alavont' /etc/crontab /etc/cron.d /etc/cron.hourly /etc/cron.daily /var/spool/cron/crontabs 2>/dev/null | grep -vE '/(certbot|logrotate|e2scrub|sysstat)' || true",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  for (const unit of ["myorder-preview.service", "myorder-ssh-guard.service"]) {
    const index = externalWriterCandidates.indexOf(unit);
    if (index === -1) continue;
    const properties = Object.fromEntries(
      run("systemctl", [
        "show",
        unit,
        "--no-pager",
        "--property=Id,ActiveState,SubState,User,Group,ExecStart,WorkingDirectory,FragmentPath,EnvironmentFiles,Type,DropInPaths,ExecStartPre,ExecStartPost,ExecStop,ExecStopPost",
      ])
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    if (unit === "myorder-ssh-guard.service") {
      properties.rulesSha256 = run("sha256sum", ["/etc/myorder-ssh-guard.nft"]).trim().split(/\s+/)[0];
    }
    assertKnownNonWriterService(unit, properties);
    externalWriterCandidates.splice(index, 1);
  }
  if (externalWriterCandidates.length)
    throw new Error(
      `Potential external production writer/scheduler exists: ${externalWriterCandidates.join("\n")}`,
    );
  return idsByService;
}

function stopAndVerifyWriters(compose, containerBaseline) {
  const apiId = containerBaseline?.get("api")?.id;
  if (!apiId)
    throw new Error(
      "Verified production API container identity is unavailable during writer shutdown",
    );
  const running = run("docker", [
    "inspect",
    "--format",
    "{{.State.Running}}",
    apiId,
  ]).trim();
  if (running !== "false")
    throw new Error("Production API writer did not stop");
  const nginxId = containerBaseline?.get("nginx")?.id;
  if (
    !nginxId ||
    run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      nginxId,
    ]).trim() !== "false"
  )
    throw new Error(
      "Production ingress proxy did not stop; refusing snapshot/migration",
    );
  const sessions = query(
    compose,
    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid <> pg_backend_pid() AND backend_type='client backend'",
  );
  if (sessions !== "0")
    throw new Error(
      `Production database still has ${sessions} client connections; refusing snapshot/migration`,
    );
}

async function verifyProductionPayPalReadiness(compose) {
  const apiEnvironment = compose.config.services.api.environment;
  if (apiEnvironment.PAYMENT_MODE !== "disabled" || [
    apiEnvironment.PAYPAL_ENVIRONMENT,
    apiEnvironment.PAYPAL_CLIENT_ID,
    apiEnvironment.PAYPAL_CLIENT_SECRET,
    apiEnvironment.PAYPAL_WEBHOOK_ID,
  ].some(value => String(value ?? "").trim() !== ""))
    throw new Error("Production PayPal deployment-secret configuration is not disabled");
  const readReadiness = () => {
    const raw = query(
      compose,
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'tenantId', settings.tenant_id,
        'paypalEnabled', 'paypal' = ANY(COALESCE(settings.enabled_processors, '{}'::text[])),
        'ciphertext', settings.merchant_processor_config::jsonb->>'paypalRuntimeCiphertext',
        'configurationChangedAt', (SELECT MAX(changed.created_at) FROM audit_logs changed WHERE changed.tenant_id = settings.tenant_id AND changed.action = 'settings.paypal.configuration_changed'),
        'connectionReady', EXISTS (
          SELECT 1 FROM audit_logs tested
          WHERE tested.tenant_id = settings.tenant_id
            AND tested.action = 'settings.paypal.connection_tested'
            AND tested.metadata->>'environment' = 'live'
            AND tested.metadata->>'connected' = 'true'
            AND tested.created_at >= NOW() - INTERVAL '24 hours'
            AND tested.created_at >= (
              SELECT MAX(changed.created_at) FROM audit_logs changed
              WHERE changed.tenant_id = settings.tenant_id
                AND changed.action = 'settings.paypal.configuration_changed'
            )
        )
      ) ORDER BY settings.tenant_id), '[]'::jsonb)::text
      FROM admin_settings settings
      WHERE 'paypal' = ANY(COALESCE(settings.enabled_processors, '{}'::text[]))
         OR (settings.merchant_processor_config IS NOT NULL
           AND settings.merchant_processor_config::jsonb ? 'paypalRuntimeCiphertext')`,
    );
    let records;
    try { records = JSON.parse(raw); }
    catch { throw new Error("Production PayPal readiness query returned invalid evidence"); }
    return records.map(record => ({
      tenantId: record?.tenantId,
      ciphertext: record?.ciphertext,
      configurationChangedAt: record?.configurationChangedAt,
      paypalEnabled: record?.paypalEnabled,
      connectionReady: record?.connectionReady,
      config: decryptProductionPayPalSettings(record?.ciphertext, apiEnvironment.SETTINGS_ENC_KEY),
    }));
  };
  const tested = await verifyFreshProductionPayPalReadiness(readReadiness(), readReadiness);
  for (const tenantId of tested)
    console.log(`Production PayPal live connection test passed tenant=${tenantId} source=guarded-release-controller`);
}

function printAssetPreservationFailure(check) {
  return new Error(`Print asset preservation check failed: ${check}`);
}

export function assertSafePrintAssetArchive(entries, types) {
  if (!Array.isArray(entries) || !Array.isArray(types) || entries.length !== types.length)
    throw printAssetPreservationFailure("archive-metadata");
  const seen = new Set();
  for (let index = 0; index < entries.length; index++) {
    if (types[index] !== "-" && types[index] !== "d")
      throw printAssetPreservationFailure("archive-entry-type");
    const raw = entries[index];
    if (typeof raw !== "string" || raw === "" || /[\\\0\r\n]/.test(raw))
      throw printAssetPreservationFailure("archive-entry-path");
    let relative = raw;
    while (relative.startsWith("./")) relative = relative.slice(2);
    if (relative.endsWith("/")) relative = relative.slice(0, -1);
    if (relative === "" || relative === ".") continue;
    const components = relative.split("/");
    if (
      path.posix.isAbsolute(relative) ||
      components.some((component) => component === "" || component === "." || component === "..") ||
      path.posix.normalize(relative) !== relative
    )
      throw printAssetPreservationFailure("archive-entry-path");
    if (seen.has(relative))
      throw printAssetPreservationFailure("archive-entry-duplicate");
    seen.add(relative);
  }
  return true;
}

export function inspectAndExtractPrintAssetArchive(archive, destination) {
  const list = spawnSync(
    "tar",
    ["--list", "--quoting-style=escape", "--file", archive],
    { encoding: "utf8" },
  );
  const verbose = spawnSync(
    "tar",
    ["--list", "--verbose", "--quoting-style=escape", "--file", archive],
    { encoding: "utf8" },
  );
  if (list.status !== 0 || verbose.status !== 0)
    throw printAssetPreservationFailure("archive-inspection");
  const entries = String(list.stdout ?? "").split("\n").filter(Boolean);
  const verboseRows = String(verbose.stdout ?? "").split("\n").filter(Boolean);
  assertSafePrintAssetArchive(entries, verboseRows.map((row) => row[0]));
  const extracted = spawnSync(
    "tar",
    [
      "--extract",
      "--file",
      archive,
      "--directory",
      destination,
      "--no-same-owner",
      "--no-same-permissions",
    ],
    { encoding: "utf8" },
  );
  if (extracted.status !== 0)
    throw printAssetPreservationFailure("archive-extraction");
}

export function preservePrintAssetTree(source, destination) {
  let fileCount = 0;
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      throw printAssetPreservationFailure("source-tree-readable");
    }
    for (const entry of entries) {
      const sourcePath = path.join(directory, entry.name);
      let sourceStat;
      try {
        sourceStat = lstatSync(sourcePath);
      } catch {
        throw printAssetPreservationFailure("source-tree-readable");
      }
      if (sourceStat.isSymbolicLink() || (!sourceStat.isDirectory() && !sourceStat.isFile()))
        throw printAssetPreservationFailure("source-entry-type");
      if (sourceStat.isDirectory()) {
        walk(sourcePath);
        continue;
      }
      const relative = path.relative(source, sourcePath).split(path.sep).join("/");
      const match = /^(\d+)\/([a-f0-9]{64})\.(png|jpg|webp)$/.exec(relative);
      // Profile uploads share PRINT_ASSET_DIR but use server-generated UUIDs,
      // rather than content-addressed print-asset filenames.
      const profile = /^profile-images\/(\.staging\/)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(webp|meta)$/.exec(relative);
      if (!match && (!profile || (profile[2] === "meta" && !profile[1])))
        throw printAssetPreservationFailure("source-file-path");
      let bytes;
      try {
        bytes = readFileSync(sourcePath);
      } catch {
        throw printAssetPreservationFailure("source-file-readable");
      }
      if (match && createHash("sha256").update(bytes).digest("hex") !== match[2])
        throw printAssetPreservationFailure("source-content-hash");
      if (profile?.[2] === "webp" && (
        bytes.length < 12 || bytes.length > 3 * 1024 * 1024 ||
        bytes.toString("ascii", 0, 4) !== "RIFF" ||
        bytes.toString("ascii", 8, 12) !== "WEBP" ||
        bytes.readUInt32LE(4) !== bytes.length - 8
      )) throw printAssetPreservationFailure("source-profile-content");
      if (profile?.[2] === "meta") {
        let metadata;
        try { metadata = bytes.length <= 1024 ? JSON.parse(bytes.toString("utf8")) : null; }
        catch { throw printAssetPreservationFailure("source-profile-metadata"); }
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
          Object.keys(metadata).sort().join(",") !== "emailDigest,expiresAt" ||
          !/^[a-f0-9]{64}$/.test(metadata.emailDigest) ||
          !Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt <= 0)
          throw printAssetPreservationFailure("source-profile-metadata");
      }
      const target = path.resolve(destination, relative);
      if (!target.startsWith(`${path.resolve(destination)}${path.sep}`))
        throw printAssetPreservationFailure("destination-path");
      const parent = path.dirname(target);
      try {
        if (existsSync(parent)) {
          const parentStat = lstatSync(parent);
          if (parentStat.isSymbolicLink() || !parentStat.isDirectory())
            throw printAssetPreservationFailure("destination-entry-type");
        } else {
          mkdirSync(parent, { recursive: true, mode: profile ? 0o700 : 0o750 });
        }
        assertRealFilesystemPath(parent, "directory");
        if (existsSync(target)) {
          const targetStat = lstatSync(target);
          if (targetStat.isSymbolicLink() || !targetStat.isFile())
            throw printAssetPreservationFailure("destination-entry-type");
          if (!readFileSync(target).equals(bytes))
            throw printAssetPreservationFailure("destination-content-mismatch");
        } else {
          writeFileSync(target, bytes, { flag: "wx", mode: profile ? 0o600 : 0o640 });
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Print asset preservation check failed:"))
          throw error;
        throw printAssetPreservationFailure("destination-write");
      }
      fileCount++;
    }
  };
  walk(source);
  return Object.freeze({ fileCount });
}

export function hasExactPersistentPrintAssetMount(inspectedApi, destination) {
  const expectedSource = path.resolve(destination);
  const matches = (inspectedApi?.Mounts ?? []).filter(
    (mount) =>
      mount?.Type === "bind" &&
      mount?.Destination === "/var/lib/myorder/print-assets" &&
      path.resolve(String(mount.Source ?? "")) === expectedSource &&
      mount?.RW === true,
  );
  return matches.length === 1;
}

function safePrintAssetsCopy(apiId, sharedRoot) {
  if (!apiId)
    throw new Error(
      "Verified API container identity is unavailable; cannot preserve print assets",
    );
  const destination = path.join(sharedRoot, "print-assets");
  if (existsSync(destination))
    assertRealFilesystemPath(destination, "directory");
  mkdirSync(destination, { recursive: true, mode: 0o750 });
  const temp = path.join(sharedRoot, `.print-assets-import-${process.pid}`);
  const validation = path.join(sharedRoot, `.print-assets-validation-${process.pid}`);
  const archive = path.join(sharedRoot, `.print-assets-import-${process.pid}.tar`);
  if (existsSync(temp))
    throw new Error("Print-asset import temporary path already exists");
  if (existsSync(validation))
    throw new Error("Print-asset validation temporary path already exists");
  if (existsSync(archive))
    throw new Error("Print-asset import archive already exists");
  mkdirSync(temp, { mode: 0o700 });
  const inspectedApi = JSON.parse(run("docker", ["inspect", apiId]))[0];
  const alreadyPersistent = hasExactPersistentPrintAssetMount(inspectedApi, destination);
  if (alreadyPersistent) mkdirSync(validation, { mode: 0o700 });
  const archiveFd = openSync(archive, "wx", 0o600);
  try {
    const copied = spawnSync(
      "docker",
      ["cp", `${apiId}:/var/lib/myorder/print-assets/.`, "-"],
      { encoding: "utf8", stdio: ["ignore", archiveFd, "pipe"] },
    );
    closeSync(archiveFd);
    if (copied.status !== 0) {
      if (
        /could not find the file|no such file or directory/i.test(
          copied.stderr ?? "",
        )
      )
        return;
      throw printAssetPreservationFailure("container-copy");
    }
    inspectAndExtractPrintAssetArchive(archive, temp);
    // An exact verified bind mount means the container copy came from the
    // destination itself. Validate it through a private copy without trying
    // to rewrite app-owned profile directories on the host.
    preservePrintAssetTree(temp, alreadyPersistent ? validation : destination);
  } finally {
    try { closeSync(archiveFd); } catch {}
    rmSync(temp, { recursive: true, force: true });
    rmSync(validation, { recursive: true, force: true });
    rmSync(archive, { force: true });
  }
}

export function releaseRepresentativeCountsSql(ledgerRows) {
  let result = "SELECT 'orders='||(SELECT count(*) FROM orders)||';inventory_transaction_log='||(SELECT count(*) FROM inventory_transaction_log)||';inventory_reservations='||(SELECT count(*) FROM inventory_reservations)||';inventory_balances='||(SELECT count(*) FROM inventory_balances)||';catalog_items='||(SELECT count(*) FROM catalog_items)||';order_items='||(SELECT count(*) FROM order_items)";
  if (ledgerRows >= 72) result += "||';order_notification_jobs='||(SELECT count(*) FROM order_notification_jobs)";
  if (ledgerRows >= 74) result += "||';zappy_campaigns='||(SELECT count(*) FROM zappy_campaigns)||';zappy_campaign_recipients='||(SELECT count(*) FROM zappy_campaign_recipients)||';zappy_campaign_impressions='||(SELECT count(*) FROM zappy_campaign_impressions)";
  if (ledgerRows >= 74) result += "||';support_threads='||(SELECT count(*) FROM support_threads)||';support_messages='||(SELECT count(*) FROM support_messages)||';digital_checkout_attempts='||(SELECT count(*) FROM digital_checkout_attempts)||';customer_credit_ledger='||(SELECT count(*) FROM customer_credit_ledger)";
  if (ledgerRows >= 75) result += "||';support_escalation_jobs='||(SELECT count(*) FROM support_escalation_jobs)";
  if (ledgerRows >= 76) result += "||';zappy_knowledge_revisions='||(SELECT count(*) FROM zappy_knowledge_revisions)||';notifications='||(SELECT count(*) FROM notifications)";
  if (ledgerRows >= 77) result += "||';customer_order_alert_jobs='||(SELECT count(*) FROM customer_order_alert_jobs)";
  return result;
}

function createSnapshot(compose, backupRoot, baseline) {
  const sourceApi = baseline?.get("api");
  const sourcePlatform = baseline?.get("platform");
  if (!sourceApi?.revision || !sourceApi?.imageId || !sourcePlatform?.revision || !sourcePlatform?.imageId)
    throw new Error("Verified runtime identities are required for snapshot provenance");
  const releaseRoot = path.join(
    PRODUCTION.root,
    "releases",
    releaseIdentity.sha,
  );
  if (path.resolve(backupRoot).startsWith(releaseRoot + path.sep))
    throw new Error("Snapshot path cannot be inside the disposable release");
  assertRealFilesystemPath(path.dirname(backupRoot), "directory");
  if (existsSync(backupRoot)) assertRealFilesystemPath(backupRoot, "directory");
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  assertRealFilesystemPath(backupRoot, "directory");
  const stat = statSync(backupRoot);
  if ((stat.mode & 0o077) !== 0)
    throw new Error(
      "Snapshot directory permissions must deny group/other access",
    );
  const stamp = new Date()
    .toISOString()
    .replaceAll(":", "")
    .replaceAll("-", "")
    .replace(/\.\d{3}/, "");
  const archive = path.join(
    backupRoot,
    `alavont-before-${releaseIdentity.sha}-${stamp}.dump`,
  );
  const partial = `${archive}.partial`;
  const dbUser = String(compose.config.services.db.environment.POSTGRES_USER);
  const identity = query(
    compose,
    `SELECT current_database() || '|' || current_user || '|' || current_setting('server_version')`,
  );
  if (!identity.startsWith(`${PRODUCTION.database}|${dbUser}|`))
    throw new Error("Snapshot database identity mismatch");
  const ledger = query(
    compose,
    "SELECT id || '|' || hash || '|' || created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
  );
  if (!CUSTOMER_ALERT_RELEASE_ROWS.includes(ledger.split("\n").length))
    throw new Error(
      "Expected exact 76 or 77-row customer alert snapshot ledger",
    );
  const counts = query(
    compose,
    releaseRepresentativeCountsSql(ledger.split("\n").length),
  );
  const fd = openSync(partial, "wx", 0o600);
  try {
    const result = spawnSync(
      "docker",
      [
        ...compose.args,
        "exec",
        "-T",
        "db",
        "pg_dump",
        "-U",
        dbUser,
        "-d",
        PRODUCTION.database,
        "--format=custom",
        "--no-owner",
        "--no-acl",
      ],
      {
        env: { ...process.env, DEPLOY_SHA: releaseIdentity.sha },
        stdio: ["ignore", fd, "pipe"],
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`pg_dump failed with status ${result.status}`);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
  if (statSync(partial).size === 0)
    throw new Error("Production snapshot archive is empty");
  const tocFd = openSync(`${archive}.toc`, "wx", 0o600);
  const tocInputFd = openSync(partial, "r");
  const toc = spawnSync(
    "docker",
    [...compose.args, "exec", "-T", "db", "pg_restore", "--list"],
    {
      env: { ...process.env, DEPLOY_SHA: releaseIdentity.sha },
      stdio: [tocInputFd, tocFd, "pipe"],
    },
  );
  closeSync(tocInputFd);
  closeSync(tocFd);
  if (toc.error || toc.status !== 0 || statSync(`${archive}.toc`).size === 0)
    throw new Error("Production snapshot archive inspection failed");
  const digest = createHash("sha256")
    .update(readFileSync(partial))
    .digest("hex");
  writeFileSync(`${archive}.sha256`, `${digest}  ${path.basename(archive)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  writeFileSync(
    `${archive}.metadata.json`,
    `${JSON.stringify({ sourceApiRevision: sourceApi.revision, sourceApiImage: sourceApi.imageId, sourcePlatformRevision: sourcePlatform.revision, sourcePlatformImage: sourcePlatform.imageId, targetSha: releaseIdentity.sha, targetTree: releaseIdentity.tree, productionProject: PRODUCTION.project, database: PRODUCTION.database, databaseIdentity: identity, ledgerRows: ledger.split("\n").length, ledger, representativeCounts: counts, archiveSha256: digest, capturedAt: new Date().toISOString() }, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  chmodSync(partial, 0o600);
  renameSync(partial, archive);
  return { archive, digest, ledger, identity, counts };
}

const PRE_RELEASE_TABLES = Object.freeze([
  "orders",
  "inventory_transaction_log",
  "inventory_reservations",
  "inventory_balances",
  "admin_settings",
  "tenants",
  "print_jobs",
  "woocommerce_webhook_events",
]);
const PRE_RELEASE_NAMED_INDEXES = Object.freeze([
  "admin_settings_tenant_id_unique_idx",
]);
const PRE_RELEASE_UNIQUE_INDEXES = Object.freeze([
  ["catalog_items_tenant_id_id_unique", "tenant_id, id"],
  ["inventory_locations_tenant_id_id_unique", "tenant_id, id"],
  ["orders_tenant_id_id_unique", "tenant_id, id"],
  ["users_tenant_id_id_unique", "tenant_id, id"],
]);

function relationTypeExpression(name) {
  return `COALESCE((SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'i' THEN 'index' WHEN 'I' THEN 'partitioned index' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table' ELSE 'other' END FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='${name}'), 'missing')`;
}

export function preReleaseSchemaDiagnosticSql() {
  let ordinal = 0;
  const facts = [];
  const add = (id, actual) => facts.push(`SELECT ${++ordinal} AS ordinal, '${id}'::text AS id, ${actual}::text AS actual`);
  add("migration_ledger_rows", "(SELECT count(*) FROM drizzle.__drizzle_migrations)");
  for (const name of PRE_RELEASE_TABLES)
    add(`public.${name}`, relationTypeExpression(name));
  for (const name of PRE_RELEASE_NAMED_INDEXES)
    add(`public.${name}`, relationTypeExpression(name));
  add("public.catalogue_inventory_reconciliation_events", relationTypeExpression("catalogue_inventory_reconciliation_events"));
  add("public.inventory_history_baseline_repair_events", relationTypeExpression("inventory_history_baseline_repair_events"));
  add("public.location_pickup_schedules", relationTypeExpression("location_pickup_schedules"));
  for (const [table, columns] of [
    ["orders", ["pickup_location_id", "pickup_at", "pickup_schedule_snapshot"]],
    ["uber_direct_settings", ["pickup_latitude", "pickup_longitude", "external_store_id", "pickup_window_minutes", "dropoff_window_minutes"]],
    ["uber_delivery_quotes", ["pickup_location_id", "pickup_at", "pickup_schedule_snapshot", "manifest_total_value", "external_store_id"]],
  ]) {
    for (const column of columns)
      add(`public.${table}.${column}`, `CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' AND column_name='${column}') THEN 'present' ELSE 'missing' END`);
  }
  for (const [name, columns] of PRE_RELEASE_UNIQUE_INDEXES) {
    add(
      `public.${name}`,
      `CASE WHEN EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='${name}' AND indexdef LIKE 'CREATE UNIQUE INDEX% (${columns})') THEN 'matching unique index' WHEN to_regclass('public.${name}') IS NOT NULL THEN 'present with unexpected definition' ELSE 'missing' END`,
    );
  }
  add(
    "public.tenants_slug_ci_unique_idx",
    `CASE WHEN EXISTS (
      SELECT 1
      FROM pg_index i
      JOIN pg_class index_class ON index_class.oid=i.indexrelid
      JOIN pg_namespace index_schema ON index_schema.oid=index_class.relnamespace
      WHERE i.indrelid='public.tenants'::regclass
        AND index_schema.nspname='public'
        AND index_class.relname='tenants_slug_ci_unique_idx'
        AND i.indisunique AND i.indisvalid AND i.indisready
        AND i.indnatts=1 AND i.indnkeyatts=1
        AND i.indpred IS NULL
        AND pg_get_indexdef(i.indexrelid, 1, true)='lower(slug)'
    ) THEN 'matching unique index' WHEN to_regclass('public.tenants_slug_ci_unique_idx') IS NOT NULL THEN 'present with unexpected definition' ELSE 'missing' END`,
  );
  add("admin_settings_duplicate_tenant_groups", "(SELECT count(*) FROM (SELECT tenant_id FROM admin_settings GROUP BY tenant_id HAVING count(*) > 1) duplicate_groups)");
  add("tenants_duplicate_casefolded_slug_groups", "(SELECT count(*) FROM (SELECT lower(slug) FROM tenants GROUP BY lower(slug) HAVING count(*) > 1) duplicate_groups)");
  return `SELECT COALESCE(json_agg(json_build_object('id', id, 'actual', actual) ORDER BY ordinal), '[]'::json)::text FROM (${facts.join(" UNION ALL ")}) schema_facts`;
}

export async function loadPreservedSnapshot(backupRoot) {
  assertRealFilesystemPath(backupRoot, "directory");
  const prefix = `alavont-before-${PRESERVED_SNAPSHOT.targetSha}-`;
  const suffix = ".dump.metadata.json";
  const candidates = [];
  for (const entry of readdirSync(backupRoot)) {
    if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) continue;
    const metadataPath = path.join(backupRoot, entry);
    assertRealFilesystemPath(metadataPath, "file");
    let metadata;
    try {
      metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    } catch {
      throw new Error("Preserved production snapshot metadata JSON is invalid");
    }
    candidates.push({ metadataPath, metadata });
  }
  const selected = selectPreservedSnapshotMetadata(candidates);
  const archive = selected.metadataPath.slice(0, -".metadata.json".length);
  if (path.basename(archive) !== PRESERVED_SNAPSHOT.archiveName)
    throw new Error("Pinned preserved production snapshot path differs from the approved path");
  for (const filename of [archive, `${archive}.sha256`, `${archive}.toc`])
    assertRealFilesystemPath(filename, "file");
  const digest = PRESERVED_SNAPSHOT.archiveSha256;
  if ((await sha256File(archive)) !== digest)
    throw new Error("Preserved production snapshot archive SHA-256 differs from the approved digest");
  if (readFileSync(`${archive}.sha256`, "utf8") !== `${digest}  ${path.basename(archive)}\n`)
    throw new Error("Preserved production snapshot checksum sidecar differs from metadata");
  if (!readFileSync(`${archive}.toc`, "utf8").includes("TABLE DATA"))
    throw new Error("Preserved production snapshot archive inspection is incomplete");
  return {
    archive,
    digest,
    ledger: selected.metadata.ledger,
    identity: selected.metadata.databaseIdentity,
    counts: selected.metadata.representativeCounts,
  };
}

/** A PostgreSQL image first starts a temporary Unix-socket-only server to
 * initialize the database, then stops it and starts the final server. A
 * socket readiness probe can succeed against that temporary server. Require
 * an actual SQL connection to the final TCP listener inside the network-none
 * recovery container, with a bounded wait. */
export function waitForIsolatedRecoveryPostgres(name, {
  spawn = spawnSync,
  sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000),
  attempts = 90,
} = {}) {
  for (let i = 0; i < attempts; i++) {
    const check = spawn("docker", [
      "exec", name, "psql", "-h", "127.0.0.1", "-U", "postgres",
      "-d", "alavont_recovery", "-X", "-v", "ON_ERROR_STOP=1", "-Atc", "SELECT 1",
    ], { encoding: "utf8", timeout: 5000 });
    if (!check.error && check.status === 0 && check.stdout?.trim() === "1") return true;
    if (i + 1 < attempts) sleep();
  }
  throw new Error("Isolated recovery database final TCP listener did not become ready");
}

function restoreSnapshotInIsolation(snapshot) {
  const name = `myorder-release1-restore-${process.pid}-${Date.now()}`;
  if (spawnSync("docker", ["inspect", name], { stdio: "ignore" }).status === 0)
    throw new Error("Unique isolated recovery container name already exists");
  run("docker", [
    "run",
    "--detach",
    "--rm",
    "--network",
    "none",
    "--pull=never",
    "--name",
    name,
    "--label",
    "com.myorder.recovery-test=true",
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "-e",
    "POSTGRES_DB=alavont_recovery",
    "postgres:16-alpine",
  ]);
  const started = true;
  try {
    waitForIsolatedRecoveryPostgres(name);
    const fd = openSync(snapshot.archive, "r");
    const result = spawnSync(
      "docker",
      [
        "exec",
        "-i",
        name,
        "pg_restore",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-d",
        "alavont_recovery",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
      ],
      { stdio: [fd, "pipe", "pipe"] },
    );
    closeSync(fd);
    if (result.error || result.status !== 0)
      throw new Error("Isolated database restore failed");
    const expectedLedger = snapshot.ledger;
    const recoveredLedger = run("docker", [
      "exec",
      name,
      "psql",
      "-U",
      "postgres",
      "-d",
      "alavont_recovery",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atc",
      "SELECT id || '|' || hash || '|' || created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
    ]);
    if (recoveredLedger.trim() !== expectedLedger.trim())
      throw new Error(
        "Isolated restore migration ledger differs from snapshot source",
      );
    const ledgerRows = recoveredLedger.trim().split("\n").filter(Boolean).length;
    if (!VERIFIED_RESTORE_LEDGER_ROWS.includes(ledgerRows))
      throw new Error("Isolated restore does not have a recognized 0077-through-0092 predecessor lineage");
    const invariantJson = run("docker", [
      "exec",
      name,
      "psql",
      "-U",
      "postgres",
      "-d",
      "alavont_recovery",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atc",
      preReleaseSchemaDiagnosticSql(),
    ]);
    let invariantRows;
    try {
      invariantRows = JSON.parse(invariantJson);
    } catch {
      throw new Error("Isolated restore schema diagnostic returned invalid JSON");
    }
    assertPreReleaseSchemaInvariantDiagnostics(invariantRows, ledgerRows);
    if (CUSTOMER_ALERT_RELEASE_ROWS.includes(ledgerRows)) {
      const predecessor = run("docker", ["exec", name, "psql", "-U", "postgres", "-d", "alavont_recovery", "-X", "-v", "ON_ERROR_STOP=1", "-Atc", `SELECT ${customerAlertSchemaSql(ledgerRows)}`]).trim();
      if (predecessor !== "t") throw new Error("Isolated restore integrated predecessor schema does not match ledger");
    }
    const counts = run("docker", [
      "exec",
      name,
      "psql",
      "-U",
      "postgres",
      "-d",
      "alavont_recovery",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atc",
      releaseRepresentativeCountsSql(ledgerRows),
    ]);
    if (counts.trim() !== snapshot.counts.trim())
      throw new Error(
        "Restored representative table counts differ from snapshot metadata",
      );
    const migrations = CUSTOMER_ALERT_RELEASE_ROWS.includes(ledgerRows)?customerAlertMigrationPlan(ledgerRows):migrationsForRestoredLedger(ledgerRows,{integratedRelease:INTEGRATED_RELEASE_LEDGER_ROWS.includes(ledgerRows)});
    for (const [migration, filename] of migrations) {
      const migrationPath = path.join(
        PRODUCTION.root,
        "releases",
        releaseIdentity.sha,
        "lib/db/drizzle",
        filename,
      );
      assertRealFilesystemPath(migrationPath, "file");
      const migrationSource = readFileSync(migrationPath);
      if (createHash("sha256").update(migrationSource).digest("hex") !== migration.sha256)
        throw new Error(`Migration ${migration.tag.slice(0, 4)} source checksum differs from the reviewed candidate`);
      const migrationFd = openSync(migrationPath, "r");
      const rehearsal = spawnSync(
        "docker",
        [
          "exec",
          "-i",
          name,
          "psql",
          "-U",
          "postgres",
          "-d",
          "alavont_recovery",
          "-X",
          "-v",
          "ON_ERROR_STOP=1",
          "--single-transaction",
        ],
        { stdio: [migrationFd, "pipe", "pipe"] },
      );
      closeSync(migrationFd);
      if (rehearsal.error || rehearsal.status !== 0)
        throw new Error(`Isolated migration ${migration.tag.slice(0, 4)} rehearsal failed`);
    }
    const rehearsalVerified = run("docker", [
      "exec",
      name,
      "psql",
      "-U",
      "postgres",
      "-d",
      "alavont_recovery",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atc",
      `SELECT
        to_regclass('public.catalogue_inventory_reconciliation_events') IS NOT NULL
        AND to_regprocedure('public.prevent_catalogue_reconciliation_mutation()') IS NOT NULL
        AND to_regprocedure('public.block_live_inventory_model_change()') IS NOT NULL
        AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('catalogue_inventory_reconciliation_immutable','catalogue_product_inventory_model_guard') AND NOT tgisinternal)=2
        AND to_regclass('public.inventory_history_baseline_repair_events') IS NOT NULL
        AND to_regprocedure('public.prevent_inventory_history_baseline_repair_mutation()') IS NOT NULL
        AND (SELECT count(*) FROM pg_trigger WHERE tgname='inventory_history_baseline_repair_events_immutable' AND NOT tgisinternal)=1
        AND (SELECT pg_get_constraintdef(oid,true) FROM pg_constraint WHERE conrelid='public.inventory_movements'::regclass AND conname='inventory_movements_quantity_nonzero')
          = $$CHECK (quantity_delta <> 0::numeric OR quantity_delta = 0::numeric AND movement_type = 'correction'::text AND source_type = 'verified_opening_count'::text AND reason_code = 'opening_count'::text AND pre_quantity = 0::numeric AND post_quantity = 0::numeric AND destination_location_id IS NULL AND unit_cost IS NULL AND extended_cost = 0::numeric)$$
        AND to_regclass('public.shift_earning_lines') IS NOT NULL
        AND to_regclass('public.shift_commission_order_snapshots') IS NOT NULL
        AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('shift_earning_lines_immutable','shift_commission_order_snapshots_immutable','commission_refund_adjustments_immutable','shift_earning_adjustment_applications_immutable') AND NOT tgisinternal)=4
        AND to_regclass('public.contractor_inventory_adjustments') IS NOT NULL
        AND to_regclass('public.contractor_inventory_adjustment_applications') IS NOT NULL
        AND to_regclass('public.shift_inventory_shortage_lines') IS NOT NULL
        AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('contractor_inventory_adjustments_immutable','contractor_inventory_adjustment_applications_immutable','shift_inventory_shortage_lines_immutable') AND NOT tgisinternal)=3
        AND to_regclass('public.location_pickup_schedules') IS NOT NULL
        AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='location_pickup_schedules')=10
        AND NOT EXISTS (
          SELECT 1 FROM (VALUES
            ('id','int4','NO'), ('tenant_id','int4','NO'), ('location_id','int4','NO'),
            ('time_zone','text','NO'), ('weekly_hours','jsonb','NO'), ('exceptions','jsonb','NO'),
            ('slot_minutes','int4','NO'), ('max_advance_days','int4','NO'), ('version','int4','NO'),
            ('updated_at','timestamptz','NO')
          ) AS expected(column_name, udt_name, is_nullable)
          WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
            AND c.table_name='location_pickup_schedules' AND c.column_name=expected.column_name
            AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
        )
        AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.location_pickup_schedules'::regclass AND conname IN ('location_pickup_schedules_pkey','location_pickup_schedules_tenant_id_fkey','location_pickup_schedules_tenant_location_unique','location_pickup_schedules_tenant_location_fk','location_pickup_schedules_slot_minutes_check','location_pickup_schedules_max_advance_days_check','location_pickup_schedules_version_check') AND convalidated)=7
        AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.orders'::regclass AND conname='orders_tenant_pickup_location_fk' AND contype='f' AND convalidated)
        AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name IN ('pickup_location_id','pickup_at','pickup_schedule_snapshot'))=3
        AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='uber_direct_settings' AND column_name IN ('pickup_latitude','pickup_longitude','external_store_id','pickup_window_minutes','dropoff_window_minutes'))=5
        AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.uber_direct_settings'::regclass AND conname IN ('uber_direct_settings_pickup_latitude_check','uber_direct_settings_pickup_longitude_check','uber_direct_settings_pickup_window_check','uber_direct_settings_dropoff_window_check') AND contype='c' AND convalidated)=4
        AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='uber_delivery_quotes' AND column_name IN ('pickup_location_id','pickup_at','pickup_schedule_snapshot','manifest_total_value','external_store_id'))=5
        AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.uber_delivery_quotes'::regclass AND conname='uber_delivery_quotes_tenant_pickup_location_fk' AND contype='f' AND convalidated)
        AND (${fulfillmentSchemaSql})
        AND (${storefrontClosureSchemaSql})
        AND (${holidayDecorationsSchemaSql}) AND (${staffSessionSchemaSql}) AND (${customerDebtSchemaSql}) AND (${shiftInventoryOverrideCodesSchemaSql})
        ${ledgerRows >= PRODUCTION_CURRENT_LEDGER_ROWS ? `AND (${zappySupportSchemaSql})` : ""}
        ${CUSTOMER_ALERT_RELEASE_ROWS.includes(ledgerRows) ? `AND (${customerAlertSchemaSql(77)})` : INTEGRATED_RELEASE_LEDGER_ROWS.includes(ledgerRows) ? `AND (${integratedMigrationSchemaSql(76)})` : ZAPPY_CAMPAIGN_RELEASE_LEDGER_ROWS.includes(ledgerRows)? `AND (${csrClaimSchemaSql}) AND (${zappyCampaignSchemaSql})`:""}
        AND (SELECT count(*) FROM drizzle.__drizzle_migrations)=${ledgerRows}`,
    ]).trim();
    if (rehearsalVerified !== "t")
      throw new Error("Isolated production rehearsal schema verification failed");
    if (INTEGRATED_RELEASE_LEDGER_ROWS.includes(ledgerRows)||CUSTOMER_ALERT_RELEASE_ROWS.includes(ledgerRows)) {
      const preservedLedger = run("docker", ["exec", name, "psql", "-U", "postgres", "-d", "alavont_recovery", "-X", "-v", "ON_ERROR_STOP=1", "-Atc",
        "SELECT id || '|' || hash || '|' || created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id"]).trim();
      if (preservedLedger !== recoveredLedger.trim()) throw new Error("Isolated campaign rehearsal altered the preserved ledger");
      if (ledgerRows===76) {
        const emptyJobs=run("docker",["exec",name,"psql","-U","postgres","-d","alavont_recovery","-X","-v","ON_ERROR_STOP=1","-Atc","SELECT NOT EXISTS (SELECT 1 FROM customer_order_alert_jobs)"]).trim();
        if(emptyJobs!=="t") throw new Error("Customer alert migration attempted historical job backfill");
      }
      if (ledgerRows < 76) {
        const emptyNewTables = ledgerRows===74
          ? "SELECT NOT EXISTS (SELECT 1 FROM support_escalation_jobs) AND NOT EXISTS (SELECT 1 FROM zappy_knowledge_revisions)"
          : "SELECT NOT EXISTS (SELECT 1 FROM zappy_knowledge_revisions)";
        const noNewData = run("docker", ["exec", name, "psql", "-U", "postgres", "-d", "alavont_recovery", "-X", "-v", "ON_ERROR_STOP=1", "-Atc",emptyNewTables]).trim();
        if (noNewData !== "t") throw new Error("Integrated migration created unexpected escalation or knowledge data");
      }
    }
    const countsAfterRehearsal = run("docker", [
      "exec", name, "psql", "-U", "postgres", "-d", "alavont_recovery",
      "-X", "-v", "ON_ERROR_STOP=1", "-Atc",
      releaseRepresentativeCountsSql(ledgerRows),
    ]).trim();
    if (countsAfterRehearsal !== snapshot.counts.trim())
      throw new Error("Migration 0077-through-0092 rehearsal changed representative production data counts");
    const isolation = JSON.parse(run("docker", ["inspect", name]))[0];
    if (
      isolation.HostConfig.NetworkMode !== "none" ||
      isolation.Config.Labels?.["com.myorder.recovery-test"] !== "true" ||
      isolation.Mounts?.length !== 1 ||
      isolation.Mounts[0].Destination !== "/var/lib/postgresql/data"
    )
      throw new Error(
        "Recovery database isolation label/network/volume mismatch",
      );
    return {
      counts: counts.trim(),
      ledgerRows,
      isolated: true,
      migration0077: ledgerRows === 51,
      migration0078: ledgerRows <= 52,
      migration0079: true,
      migration0080: true,
      migration0081: true,
      migration0082: true,
      migration0083: true,
    };
  } finally {
    if (started) {
      const inspected = spawnSync("docker", ["inspect", name], {
        encoding: "utf8",
      });
      if (inspected.status === 0) {
        const container = JSON.parse(inspected.stdout)[0];
        if (
          container.Config.Labels?.["com.myorder.recovery-test"] !== "true" ||
          container.HostConfig.NetworkMode !== "none"
        )
          throw new Error(
            "Refusing to remove a container that is not the isolated recovery clone",
          );
        run("docker", ["stop", name]);
      }
    }
  }
}

function verifyMigrationSourceChecksums(releaseRoot) {
  for (const [migration, filename] of [
    [MIGRATION_0080, "0080_csr_delivery_closeout_accounting.sql"],
    [MIGRATION_0081, "0081_csr_inventory_accountability.sql"],
    [MIGRATION_0082, "0082_location_pickup_scheduling.sql"],
    [MIGRATION_0083, "0083_uber_quote_authoritative_settings.sql"],
    ...FORWARD_MIGRATIONS.map(migration => [migration, `${migration.tag}.sql`]),
    [STOREFRONT_CLOSURE_MIGRATION, `${STOREFRONT_CLOSURE_MIGRATION.tag}.sql`],
    [HOLIDAY_DECORATIONS_MIGRATION, `${HOLIDAY_DECORATIONS_MIGRATION.tag}.sql`],
    [STAFF_SESSIONS_MIGRATION, `${STAFF_SESSIONS_MIGRATION.tag}.sql`],
    [CUSTOMER_DEBT_MIGRATION, `${CUSTOMER_DEBT_MIGRATION.tag}.sql`],
    [SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION, `${SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION.tag}.sql`],
    ...POST_0092_MIGRATIONS.map(migration => [migration, `${migration.tag}.sql`]),
    [ZAPPY_SUPPORT_MIGRATION, `${ZAPPY_SUPPORT_MIGRATION.tag}.sql`],
    [CSR_CLAIM_ALERT_MIGRATION, `${CSR_CLAIM_ALERT_MIGRATION.tag}.sql`],
    [ZAPPY_CAMPAIGN_MIGRATION, `${ZAPPY_CAMPAIGN_MIGRATION.tag}.sql`],
    ...integratedMigrationPlan(74),
    ...customerAlertMigrationPlan(76),
  ]) {
    const migrationPath = path.join(releaseRoot, "lib/db/drizzle", filename);
    if (createHash("sha256").update(readFileSync(migrationPath)).digest("hex") !== migration.sha256)
      throw new Error(`Migration ${migration.tag.slice(0, 4)} source checksum differs from the reviewed candidate`);
  }
}

function verifyMigration(compose) {
  const actual = query(
    compose,
    "SELECT substring(hash from 1 for 0) || id::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
  );
  const ledgerRows = actual.split("\n").length;
  if (ledgerRows !== PRODUCTION_INTEGRATED_LEDGER_ROWS)
    throw new Error("Production migration ledger must have 77 applied entries for this release");
  const journal = JSON.parse(
    readFileSync(
      path.join(compose.releaseRoot, "lib/db/drizzle/meta/_journal.json"),
      "utf8",
    ),
  );
  if (journal.entries.length !== PRODUCTION_INTEGRATED_LEDGER_ROWS ||
      journal.entries[71]?.tag !== ZAPPY_SUPPORT_MIGRATION.tag ||
      journal.entries[72]?.tag !== CSR_CLAIM_ALERT_MIGRATION.tag ||
      journal.entries[73]?.tag !== ZAPPY_CAMPAIGN_MIGRATION.tag ||
      journal.entries[74]?.tag !== ZAPPY_ADI_HANDOFF_MIGRATION.tag || String(journal.entries[74]?.when)!==ZAPPY_ADI_HANDOFF_MIGRATION.timestamp ||
      journal.entries[75]?.tag !== ZAPPY_KNOWLEDGE_MIGRATION.tag || String(journal.entries[75]?.when)!==ZAPPY_KNOWLEDGE_MIGRATION.timestamp ||
      journal.entries[76]?.tag!==CUSTOMER_ALERT_MIGRATION.tag || String(journal.entries[76]?.when)!==CUSTOMER_ALERT_MIGRATION.timestamp ||
      INTEGRATED_PRODUCTION_MIGRATIONS.some(tag => !journal.entries.some(entry => entry.tag === tag))) {
    throw new Error("Candidate migration journal must contain the reviewed ordered 77-entry customer alert lineage");
  }
  verifyMigrationSourceChecksums(compose.releaseRoot);
  const validator = run(
    "docker",
    [
      ...compose.args,
      "run",
      "--rm",
      "--no-deps",
      "--entrypoint",
      "pnpm",
      "migrate",
      "--filter",
      "@workspace/db",
      "db:validate-migrations",
    ],
    { env: { ...process.env, DEPLOY_SHA: releaseIdentity.sha } },
  );
  for (const tag of INTEGRATED_PRODUCTION_MIGRATIONS)
    if (!validator.includes(`APPLIED ${tag} `))
      throw new Error(`Post-migration validator did not confirm ${tag}`);
  if (!validator.includes(`APPLIED ${MIGRATION_0077.tag} `))
    throw new Error(`Post-migration validator did not preserve ${MIGRATION_0077.tag}`);
  if (!validator.includes(`APPLIED ${MIGRATION_0078.tag} `))
    throw new Error(`Post-migration validator did not preserve ${MIGRATION_0078.tag}`);
  if (classifyCustomerAlertLineage(validator).state !== "applied")
    throw new Error(
      "Post-migration validator did not confirm the complete candidate migration lineage",
    );
  const candidateSchema = query(compose, `
    SELECT (${fulfillmentSchemaSql}) AND
      (${storefrontClosureSchemaSql}) AND
      (${holidayDecorationsSchemaSql}) AND (${staffSessionSchemaSql}) AND (${customerDebtSchemaSql}) AND (${shiftInventoryOverrideCodesSchemaSql}) AND
      (${customerAlertSchemaSql(77)}) AND
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='catalogue_options' AND column_name='option_values' AND udt_name='jsonb')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='catalog_items' AND column_name='barcode' AND udt_name='text')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='order_items' AND column_name='variant_snapshot' AND udt_name='jsonb')
      AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='catalog_items_tenant_sku_ci_unique' AND i.indisunique AND i.indisvalid AND i.indisready)
      AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='catalog_items_tenant_woo_variation_unique' AND i.indisunique AND i.indisvalid AND i.indisready)
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='admin_settings' AND column_name='wc_webhook_secret')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='admin_settings' AND column_name='wc_store_url' AND column_default IS NULL)
      AND to_regclass('public.woocommerce_webhook_events') IS NOT NULL
      AND (SELECT count(*)=12 FROM information_schema.columns WHERE table_schema='public' AND table_name='woocommerce_webhook_events')
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('id','int8','NO'), ('tenant_id','int4','NO'), ('delivery_id','text','NO'),
          ('topic','text','NO'), ('product_id','text','NO'), ('payload_sha256','text','NO'),
          ('status','text','NO'), ('attempt_count','int4','NO'), ('error_code','text','YES'),
          ('created_at','timestamptz','NO'), ('updated_at','timestamptz','NO'), ('processed_at','timestamptz','YES')
        ) AS expected(column_name, udt_name, is_nullable)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
          AND c.table_name='woocommerce_webhook_events' AND c.column_name=expected.column_name
          AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
      )
      AND (SELECT count(*)=3 FROM pg_constraint WHERE conrelid='public.woocommerce_webhook_events'::regclass AND contype IN ('p','c','u'))
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.woocommerce_webhook_events'::regclass AND conname='woocommerce_webhook_events_tenant_id_fkey' AND contype='f' AND convalidated)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.woocommerce_webhook_events'::regclass AND conname='woocommerce_webhook_events_pkey' AND contype='p' AND convalidated)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.woocommerce_webhook_events'::regclass AND conname='woocommerce_webhook_events_tenant_delivery_unique' AND contype='u' AND convalidated)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.woocommerce_webhook_events'::regclass AND conname='woocommerce_webhook_events_status_check' AND contype='c' AND convalidated)
  `);
  if (candidateSchema !== "t") throw new Error("Candidate 0075/0076 physical schema verification failed");
  const reconciliationSchema = query(compose, `
    SELECT
      to_regclass('public.catalogue_inventory_reconciliation_events') IS NOT NULL
      AND to_regprocedure('public.prevent_catalogue_reconciliation_mutation()') IS NOT NULL
      AND to_regprocedure('public.block_live_inventory_model_change()') IS NOT NULL
      AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('catalogue_inventory_reconciliation_immutable','catalogue_product_inventory_model_guard') AND NOT tgisinternal)=2
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0077.timestamp})=1
  `);
  if (reconciliationSchema !== "t")
    throw new Error("Migration 0077 reconciliation schema is absent or structurally invalid");
  const repairSchema = query(compose, `
    SELECT
      to_regclass('public.inventory_history_baseline_repair_events') IS NOT NULL
      AND to_regprocedure('public.prevent_inventory_history_baseline_repair_mutation()') IS NOT NULL
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='inventory_history_baseline_repair_events')=10
      AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND contype IN ('p','f','u'))=5
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND conname='inventory_history_baseline_repair_events_pkey' AND contype='p' AND convalidated)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND contype='f' AND convalidated AND pg_get_constraintdef(oid,true)='FOREIGN KEY (tenant_id) REFERENCES tenants(id)')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND contype='f' AND convalidated AND pg_get_constraintdef(oid,true)='FOREIGN KEY (actor_user_id) REFERENCES users(id)')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND contype='f' AND convalidated AND pg_get_constraintdef(oid,true)='FOREIGN KEY (tenant_id, product_id) REFERENCES catalogue_products(tenant_id, id)')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.inventory_history_baseline_repair_events'::regclass AND contype='u' AND convalidated AND pg_get_constraintdef(oid,true)='UNIQUE (tenant_id, idempotency_key)')
      AND (SELECT count(*) FROM pg_trigger WHERE tgname='inventory_history_baseline_repair_events_immutable' AND NOT tgisinternal)=1
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0078.timestamp})=1
  `);
  if (repairSchema !== "t")
    throw new Error("Migration 0078 repair evidence schema is absent or structurally invalid");
  const zeroOpeningSchema = query(compose, `
    SELECT
      (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0079.timestamp})=1
      AND (SELECT convalidated FROM pg_constraint WHERE conrelid='public.inventory_movements'::regclass AND conname='inventory_movements_quantity_nonzero')
      AND (SELECT pg_get_constraintdef(oid,true) FROM pg_constraint WHERE conrelid='public.inventory_movements'::regclass AND conname='inventory_movements_quantity_nonzero')
        = $$CHECK (quantity_delta <> 0::numeric OR quantity_delta = 0::numeric AND movement_type = 'correction'::text AND source_type = 'verified_opening_count'::text AND reason_code = 'opening_count'::text AND pre_quantity = 0::numeric AND post_quantity = 0::numeric AND destination_location_id IS NULL AND unit_cost IS NULL AND extended_cost = 0::numeric)$$
  `);
  if (zeroOpeningSchema !== "t")
    throw new Error("Migration 0079 verified zero opening-count constraint is absent or structurally invalid");
  const closeoutAccountingSchema = query(compose, `
    SELECT
      to_regclass('public.shift_earning_lines') IS NOT NULL
      AND to_regclass('public.shift_commission_order_snapshots') IS NOT NULL
      AND to_regclass('public.commission_refund_adjustments') IS NOT NULL
      AND to_regclass('public.shift_earning_adjustment_applications') IS NOT NULL
      AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('shift_earning_lines_immutable','shift_commission_order_snapshots_immutable','commission_refund_adjustments_immutable','shift_earning_adjustment_applications_immutable') AND NOT tgisinternal)=4
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0080.timestamp})=1
  `);
  if (closeoutAccountingSchema !== "t")
    throw new Error("Migration 0080 closeout accounting schema is absent or structurally invalid");
  const inventoryAccountabilitySchema = query(compose, `
    SELECT
      to_regclass('public.contractor_inventory_adjustments') IS NOT NULL
      AND to_regclass('public.contractor_inventory_adjustment_applications') IS NOT NULL
      AND to_regclass('public.shift_inventory_shortage_lines') IS NOT NULL
      AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('contractor_inventory_adjustments_immutable','contractor_inventory_adjustment_applications_immutable','shift_inventory_shortage_lines_immutable') AND NOT tgisinternal)=3
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='contractor_inventory_apps_tenant_source_unique' AND contype='u' AND convalidated)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='shift_inventory_shortage_lines_tenant_movement_fk' AND contype='f' AND convalidated)
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0081.timestamp})=1
  `);
  if (inventoryAccountabilitySchema !== "t")
    throw new Error("Migration 0081 inventory accountability schema is absent or structurally invalid");
  const pickupSchedulingSchema = query(compose, `
    SELECT
      to_regclass('public.location_pickup_schedules') IS NOT NULL
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='location_pickup_schedules')=10
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('id','int4','NO'), ('tenant_id','int4','NO'), ('location_id','int4','NO'),
          ('time_zone','text','NO'), ('weekly_hours','jsonb','NO'), ('exceptions','jsonb','NO'),
          ('slot_minutes','int4','NO'), ('max_advance_days','int4','NO'), ('version','int4','NO'),
          ('updated_at','timestamptz','NO')
        ) AS expected(column_name, udt_name, is_nullable)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
          AND c.table_name='location_pickup_schedules' AND c.column_name=expected.column_name
          AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
      )
      AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.location_pickup_schedules'::regclass AND conname IN ('location_pickup_schedules_pkey','location_pickup_schedules_tenant_id_fkey','location_pickup_schedules_tenant_location_unique','location_pickup_schedules_tenant_location_fk','location_pickup_schedules_slot_minutes_check','location_pickup_schedules_max_advance_days_check','location_pickup_schedules_version_check') AND convalidated)=7
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.orders'::regclass AND conname='orders_tenant_pickup_location_fk' AND contype='f' AND convalidated)
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('pickup_location_id','int4','YES'), ('pickup_at','timestamptz','YES'), ('pickup_schedule_snapshot','jsonb','YES')
        ) AS expected(column_name, udt_name, is_nullable)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
          AND c.table_name='orders' AND c.column_name=expected.column_name
          AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
      )
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0082.timestamp})=1
  `);
  if (pickupSchedulingSchema !== "t")
    throw new Error("Migration 0082 pickup scheduling schema is absent or structurally invalid");
  const uberQuoteSettingsSchema = query(compose, `
    SELECT
      NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('pickup_latitude','numeric','YES'), ('pickup_longitude','numeric','YES'),
          ('external_store_id','text','YES'), ('pickup_window_minutes','int4','YES'),
          ('dropoff_window_minutes','int4','YES')
        ) AS expected(column_name, udt_name, is_nullable)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
          AND c.table_name='uber_direct_settings' AND c.column_name=expected.column_name
          AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
      )
      AND (SELECT count(*) FROM pg_constraint WHERE conrelid='public.uber_direct_settings'::regclass AND conname IN ('uber_direct_settings_pickup_latitude_check','uber_direct_settings_pickup_longitude_check','uber_direct_settings_pickup_window_check','uber_direct_settings_dropoff_window_check') AND contype='c' AND convalidated)=4
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('pickup_location_id','int4','YES'), ('pickup_at','timestamptz','YES'),
          ('pickup_schedule_snapshot','jsonb','YES'), ('manifest_total_value','int4','YES'),
          ('external_store_id','text','YES')
        ) AS expected(column_name, udt_name, is_nullable)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
          AND c.table_name='uber_delivery_quotes' AND c.column_name=expected.column_name
          AND c.udt_name=expected.udt_name AND c.is_nullable=expected.is_nullable)
      )
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.uber_delivery_quotes'::regclass AND conname='uber_delivery_quotes_tenant_pickup_location_fk' AND contype='f' AND convalidated)
      AND (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=${MIGRATION_0083.timestamp})=1
  `);
  if (uberQuoteSettingsSchema !== "t")
    throw new Error("Migration 0083 Uber quote settings schema is absent or structurally invalid");
  verifyP0Schema(compose);
  const checks = query(
    compose,
    "SELECT (SELECT indisvalid AND indisready FROM pg_index WHERE indexrelid='public.admin_settings_tenant_id_unique_idx'::regclass) AND (SELECT indisvalid AND indisready FROM pg_index WHERE indexrelid='public.tenants_slug_ci_unique_idx'::regclass)",
  );
  if (checks !== "t")
    throw new Error(
      "Required Release 1 unique indexes are not valid and ready",
    );
}

function verifyP0Schema(compose) {
  if (query(compose, "SELECT to_regclass('public.myorder_hotfix_migrations')::text") !== "myorder_hotfix_migrations")
    throw new Error("Required P0 marker table is absent");
  const verified = query(compose, `
    SELECT
      (SELECT count(*) FROM public.myorder_hotfix_migrations WHERE migration_id='p0_owner_approval_provenance') = 1
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='myorder_hotfix_migrations')=2
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='myorder_hotfix_migrations' AND ((column_name='migration_id' AND data_type='text' AND is_nullable='NO') OR (column_name='applied_at' AND data_type='timestamp with time zone' AND is_nullable='NO' AND column_default LIKE 'now()%')))=2
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.myorder_hotfix_migrations'::regclass AND contype='p' AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='public.myorder_hotfix_migrations'::regclass AND attname='migration_id')]::smallint[] AND convalidated)
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='approved_at' AND data_type='timestamp with time zone' AND is_nullable='YES')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='approved_by_clerk_id' AND data_type='text' AND is_nullable='YES')
      AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='users_owner_approval_provenance_idx' AND i.indisvalid AND i.indisready AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''approved''::text)')
  `);
  if (verified !== "t") throw new Error("Required P0 marker/provenance schema is absent or structurally invalid");
  return true;
}

export function classifyMigrationLineage(output, { zappyRelease = false, zappyCampaignRelease = false, integratedRelease = false } = {}) {
  const expected = EXPECTED_PRODUCTION_MIGRATIONS;
  const applied = APPLIED_PRODUCTION_MIGRATIONS;
  const pending = [
    ...output.matchAll(/\[migration-ledger\] PENDING ([^ ]+)/g),
  ].map((match) => match[1]);
  if (integratedRelease) {
    const summary = [...output.matchAll(/^\[migration-ledger\] recognized lineage preserved: (\d+)\/(\d+)\s*$/gm)];
    if (summary.length===1 && summary[0][2]==="76") {
      const rows=Number(summary[0][1]);
      if (INTEGRATED_RELEASE_LEDGER_ROWS.includes(rows)) {
        const expectedPending=integratedMigrationPlan(rows).map(([migration])=>migration.tag);
        const requiredApplied=rows===74?ZAPPY_CAMPAIGN_PRODUCTION_MIGRATIONS:rows===75?[...ZAPPY_CAMPAIGN_PRODUCTION_MIGRATIONS,ZAPPY_ADI_HANDOFF_MIGRATION.tag]:INTEGRATED_PRODUCTION_MIGRATIONS;
        const appliedTags=[...output.matchAll(/^\[migration-ledger\] APPLIED ([^ ]+) /gm)].map(match=>match[1]);
        if (appliedTags.length===rows && new Set(appliedTags).size===rows && JSON.stringify(pending)===JSON.stringify(expectedPending) && requiredApplied.every(tag=>appliedTags.includes(tag))) {
          // New migration status/hash lines must exactly correspond to their reviewed bytes.
          const lines=[ZAPPY_ADI_HANDOFF_MIGRATION,ZAPPY_KNOWLEDGE_MIGRATION].every(migration=>{
            const status=expectedPending.includes(migration.tag)?"PENDING":"APPLIED";
            const matches=output.split("\n").filter(line=>line.startsWith(`[migration-ledger] APPLIED ${migration.tag} `)||line.startsWith(`[migration-ledger] PENDING ${migration.tag} `));
            return matches.length===1 && matches[0].trim()===`[migration-ledger] ${status} ${migration.tag} sha256=${migration.sha256}`;
          });
          if(lines) return pending.length?"pending":"applied";
        }
      }
    }
    throw new Error("Production migration state is not the reviewed exact 74/76, 75/76, or fully applied 76/76 integrated lineage");
  }
  if (zappyCampaignRelease) {
    const summary = [...output.matchAll(/^\[migration-ledger\] recognized lineage preserved: (\d+)\/(\d+)\s*$/gm)];
    if (summary.length === 1 && summary[0][2] === "74") {
      const ledgerRows = Number(summary[0][1]);
      const plan = ledgerRows === 72 ? [ZAPPY_PRODUCTION_MIGRATIONS,[CSR_CLAIM_ALERT_MIGRATION.tag,ZAPPY_CAMPAIGN_MIGRATION.tag]]
        : ledgerRows === 73 ? [CSR_ALERT_PRODUCTION_MIGRATIONS,[ZAPPY_CAMPAIGN_MIGRATION.tag]]
        : ledgerRows === 74 ? [ZAPPY_CAMPAIGN_PRODUCTION_MIGRATIONS,[]] : null;
      if (plan && JSON.stringify(pending) === JSON.stringify(plan[1]) &&
          plan[0].every(tag => output.includes(`APPLIED ${tag} `))) return pending.length ? "pending" : "applied";
    }
    throw new Error("Production migration state is not the reviewed ordered 72/74, 73/74, or fully applied 74/74 Zappy campaign lineage");
  }
  if (zappyRelease) {
    if (pending.length === 1 && pending[0] === ZAPPY_SUPPORT_MIGRATION.tag &&
        applied.every(tag => output.includes(`APPLIED ${tag} `)) &&
        output.includes("recognized lineage preserved: 71/72")) return "pending";
    if (pending.length === 0 &&
        ZAPPY_PRODUCTION_MIGRATIONS.every(tag => output.includes(`APPLIED ${tag} `)) &&
        output.includes("recognized lineage preserved: 72/72")) return "applied";
    throw new Error("Production migration state is neither the reviewed 71/72 Zappy predecessor nor the fully applied 72/72 lineage");
  }
  if (
    pending.length === 1 && pending[0] === SHIFT_INVENTORY_OVERRIDE_CODES_MIGRATION.tag &&
    expected.slice(0, -1).every(tag => output.includes(`APPLIED ${tag} `)) &&
    output.includes("recognized lineage preserved: 66/67")
  )
    return "pending";
  if (
    pending.length === 0 &&
    expected.every((tag) => output.includes(`APPLIED ${tag} `)) &&
    output.includes("recognized lineage preserved: 67/67")
  )
    return "applied";
  if (
    pending.length === 0 &&
    applied.every((tag) => output.includes(`APPLIED ${tag} `)) &&
    output.includes("recognized lineage preserved: 71/71")
  )
    return "applied";
  throw new Error(
    `Production migration state is neither the exact 66-row pre-0092 path nor the verified 67-row applied lineage: ${pending.join(",")}`,
  );
}

function validatePendingLineage(compose) {
  verifyP0Schema(compose);
  const output = run(
    "docker",
    [
      ...compose.args,
      "run",
      "--rm",
      "--no-deps",
      "--entrypoint",
      "pnpm",
      "migrate",
      "--filter",
      "@workspace/db",
      "db:validate-migrations",
    ],
    { env: { ...process.env, DEPLOY_SHA: releaseIdentity.sha } },
  );
  const {state,rows}=classifyCustomerAlertLineage(output);
  if (query(compose,`SELECT ${customerAlertSchemaSql(rows)}`) !== "t")
    throw new Error("Production integrated physical schema does not match the reviewed ledger boundary");
  return {state,rows};
}

async function waitFor(url, expectedSha, attempts = 45) {
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(url).catch(() => null);
    if (res?.ok) {
      const body = await res.json().catch(() => ({}));
      if (body.sha === expectedSha) return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    `Health endpoint did not report expected release SHA: ${url}`,
  );
}

async function waitForApiContainer(compose, expectedSha, attempts = 45) {
  const apiId = run(
    "docker",
    [...compose.args, "ps", "--all", "--quiet", "api"],
    { env: releaseComposeEnvironment() },
  ).trim();
  if (!apiId) throw new Error("Production API container is missing");
  const probe = `fetch('http://127.0.0.1:8080/api/healthz').then(async r=>{const b=await r.json();if(!r.ok||b.sha!==${JSON.stringify(expectedSha)})process.exit(1)}).catch(()=>process.exit(1))`;
  for (let i = 0; i < attempts; i++) {
    const result = spawnSync("docker", ["exec", apiId, "node", "-e", probe], {
      stdio: "ignore",
    });
    if (result.status === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    "Production API container did not report the expected release SHA while ingress was stopped",
  );
}

async function main() {
  const [, , command, ...args] = process.argv;
  const confirmations = Object.freeze({
    preflight: "PREFLIGHT-PRODUCTION",
    rehearsal: "REHEARSE-PRODUCTION-SNAPSHOT",
    deploy: "DEPLOY-PRODUCTION",
  });
  if (!Object.hasOwn(confirmations, command))
    throw new Error(
      "Usage: production-release.mjs <preflight|rehearsal|deploy> --base-sha SHA --base-tree TREE --release-sha SHA --release-tree TREE --archive PATH --archive-sha SHA256 --tooling-sha SHA --authorized",
    );
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (
    !args.includes("--authorized") ||
    process.env.PRODUCTION_DEPLOY_CONFIRMATION !== confirmations[command]
  )
    throw new Error(
      "Production requires explicit protected-workflow authorization",
    );
  const sha = get("--release-sha");
  const tree = get("--release-tree");
  const baseSha = get("--base-sha");
  const baseTree = get("--base-tree");
  const archivePath = get("--archive");
  const archiveSha256 = get("--archive-sha");
  const toolingSha = get("--tooling-sha");
  releaseIdentity = Object.freeze({ sha, tree });
  Object.assign(process.env, {
    MYORDER_API_IMAGE: approvedImageReference("api"),
    MYORDER_PLATFORM_IMAGE: approvedImageReference("platform"),
    MYORDER_MIGRATE_IMAGE: approvedImageReference("migrate"),
    WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED: "true",
  });
  const releaseRoot = path.join(PRODUCTION.root, "releases", String(sha));
  assertRelease({ sha, tree, baseSha, baseTree, releaseRoot, archivePath, archiveSha256 });
  if (!/^[a-f0-9]{40}$/.test(toolingSha ?? ""))
    throw new Error("Invalid deployment tooling SHA");
  const controlRoot = path.join(PRODUCTION.root, "control", toolingSha);
  const overlayFile = path.join(controlRoot, "production-runtime-overlay.yml");
  const envFile = path.join(PRODUCTION.root, "deploy/.env");
  assertProductionFilesystemLayout({
    controlRoot,
    envFile,
    overlayFile,
    archivePath,
    toolingSha,
  });
  if ((await sha256File(archivePath)) !== archiveSha256)
    throw new Error("Release archive SHA-256 does not match workflow metadata");
  mkdirSync(path.dirname(releaseRoot), { recursive: true, mode: 0o755 });
  const identityPath = path.join(
    PRODUCTION.root,
    "releases",
    `${sha}.identity.json`,
  );
  const archiveEntries = run("tar", ["--list", "--gzip", "--file", archivePath])
    .split("\n")
    .filter(Boolean);
  assertReleaseArchiveEntries(archiveEntries);
  const verboseEntries = run("tar", [
    "--list",
    "--verbose",
    "--gzip",
    "--file",
    archivePath,
  ])
    .split("\n")
    .filter(Boolean);
  if (verboseEntries.some((entry) => /^[lh]/.test(entry)))
    throw new Error("Release archive symlinks and hardlinks are not accepted");
  const packagedIdentityText = run("tar", ["--extract", "--to-stdout", "--gzip", "--file", archivePath, "MYORDER-RELEASE-IDENTITY.json"], { capture: true });
  let packagedIdentity;
  try { packagedIdentity = JSON.parse(packagedIdentityText); }
  catch { throw new Error("Release archive identity manifest is invalid"); }
  assertReleaseIdentityManifest(packagedIdentity, { sha, tree });
  if (existsSync(releaseRoot)) {
    assertRealFilesystemPath(releaseRoot, "directory");
    assertRealFilesystemPath(identityPath, "file");
    let existingIdentity;
    let installedManifest;
    try {
      existingIdentity = JSON.parse(readFileSync(identityPath, "utf8"));
      installedManifest = JSON.parse(
        readFileSync(
          path.join(releaseRoot, "MYORDER-RELEASE-IDENTITY.json"),
          "utf8",
        ),
      );
    } catch {
      throw new Error("Existing versioned release identity metadata is invalid");
    }
    assertReusableReleaseIdentity(existingIdentity, {
      sha,
      tree,
      archiveSha256,
      toolingSha,
    });
    assertReleaseIdentityManifest(installedManifest, { sha, tree });
  } else {
    const unpackRoot = `${releaseRoot}.extract-${process.pid}`;
    if (existsSync(unpackRoot))
      throw new Error(
        "A prior incomplete extraction exists; refusing to overwrite it",
      );
    mkdirSync(unpackRoot, { mode: 0o755 });
    try {
      run("tar", [
        "--extract",
        "--gzip",
        "--file",
        archivePath,
        "--directory",
        unpackRoot,
        "--no-same-owner",
        "--no-same-permissions",
      ]);
      renameSync(unpackRoot, releaseRoot);
    } catch (error) {
      rmSync(unpackRoot, { recursive: true, force: true });
      throw error;
    }
    writeFileSync(
      identityPath,
      `${JSON.stringify({ sha, tree, archiveSha256, toolingSha, installedAt: new Date().toISOString() }, null, 2)}\n`,
      { flag: "wx", mode: 0o444 },
    );
  }
  if (
    realpathSync(releaseRoot) !== releaseRoot ||
    lstatSync(releaseRoot).isSymbolicLink()
  )
    throw new Error(
      "Production release directory resolved through an unexpected symlink",
    );

  if (path.dirname(fileURLToPath(import.meta.url)) !== controlRoot)
    throw new Error(
      "Loaded deployment controller location does not match the pinned control directory",
    );
  const sharedRoot = path.join(PRODUCTION.root, "shared");
  const backupRoot = path.join(sharedRoot, "production-backups");
  const snapshot = { value: null };
  let compose;
  let containerBaseline;
  let migrationState = "unknown";
  let migrationBoundaryRows=0;
  let apiStopAttempted = false;
  let migrationStarted = false;
  let replacementStarted = false;
  const actions = {
    "verify-release-images": async () => verifyApprovedReleaseImages(),
    validate: async () => {
      if (!APPROVED_REVIEWED_CHECKOUT_WRITER && (releaseIdentity.sha!==FAQ_ONLY_CANDIDATE_SHA || releaseIdentity.tree!==FAQ_ONLY_CANDIDATE_TREE))
        throw new Error("FAQ-only controller must be repinned to exact reviewed non-payment candidate");
      compose = validateComposeRuntimeConfig(releaseRoot, envFile, overlayFile);
      await verifyZappyPrivateGateway(compose.config);
      assertCsrNotificationConfig(compose.config.services.api.environment, {requireActivation:true});
      await verifyProductionPayPalReadiness(compose);
      await verifyCsrSmsProviderReadiness(compose.config.services.api.environment);
      containerBaseline = verifyWriterSet(compose);
    },
    "validate-lineage": async () => {
      verifyMigrationSourceChecksums(compose.releaseRoot);
      if (APPROVED_REVIEWED_CHECKOUT_WRITER) loadDigitalCheckoutDowngradeGuard(compose.releaseRoot);
      const boundary=validatePendingLineage(compose);
      migrationState=boundary.state; migrationBoundaryRows=boundary.rows;
      const current=containerBaseline.get("api");
      const platform=containerBaseline.get("platform");
      const apiBaseline=current?.imageId===PRODUCTION_BASELINE.apiImage && current?.revision===PRODUCTION_BASELINE.apiRevision && current?.image===PRODUCTION_BASELINE.apiReference;
      const apiApproved=current?.imageId===APPROVED_RELEASE.manifests.api && current?.revision===APPROVED_RELEASE.revisions.api && current?.image===approvedImageReference("api");
      assertCustomerAlertRuntimeBoundary(boundary,apiBaseline,apiApproved);
      if(boundary.rows===76 && (platform?.imageId!==PRODUCTION_BASELINE.platformImage||platform?.revision!==PRODUCTION_BASELINE.platformRevision||platform?.image!==PRODUCTION_BASELINE.platformReference))
        throw new Error("Customer alert predecessor platform identity mismatch");

    },
    "verify-writer-inventory": async () => {
      const current = verifyWriterSet(compose);
      if (!sameWriterInventory(current, containerBaseline))
        throw new Error(
          "Production writer/container identity changed during release preparation",
        );
    },
    "stop-writers": async () => {
      const nginxId = containerBaseline?.get("nginx")?.id;
      const apiId = containerBaseline?.get("api")?.id;
      if (!nginxId || !apiId)
        throw new Error("Verified production API/ingress container IDs are unavailable");
      apiStopAttempted = true;
      run("docker", ["stop", nginxId]);
      run("docker", ["stop", apiId]);
    },
    "verify-writers-stopped": async () => {
      stopAndVerifyWriters(compose, containerBaseline);
      const boundary=validatePendingLineage(compose);
      if (boundary.rows!==migrationBoundaryRows || boundary.state!==migrationState) throw new Error("Integrated migration boundary changed after writer shutdown");
      if(boundary.rows===77&&query(compose,"SELECT NOT EXISTS (SELECT 1 FROM customer_order_alert_jobs WHERE state='processing')")!=="t")
        throw new Error("Customer alert worker has unresolved processing jobs; no automatic restart");
      safePrintAssetsCopy(containerBaseline.get("api").id, sharedRoot);
    },
    snapshot: async () => {
      snapshot.value = createSnapshot(compose, backupRoot, containerBaseline);
    },
    "verify-snapshot": async () => {
      if (
        !snapshot.value?.archive ||
        (await sha256File(snapshot.value.archive)) !== snapshot.value.digest
      )
        throw new Error("Snapshot checksum verification failed");
      if (
        !readFileSync(`${snapshot.value.archive}.toc`, "utf8").includes(
          "TABLE DATA",
        )
      )
        throw new Error("Snapshot archive inspection is incomplete");
    },
    "restore-rehearsal": async () => {
      return restoreSnapshotInIsolation(snapshot.value);
    },
    migrate: async () => {
      if(migrationBoundaryRows===77&&migrationState==="applied") { console.log("Exact 77-row customer alert lineage already applied");return; }
      if(migrationBoundaryRows!==76||migrationState!=="pending") throw new Error("Unexpected customer alert migration boundary");
      migrationStarted=true;
      run("docker",[...compose.args,"run","--pull","never","--rm","--no-deps","migrate"],{env:releaseComposeEnvironment()});
    },
    "verify-migration": async () => {
      verifyMigration(compose);
      if(migrationBoundaryRows===76) {
        if(query(compose,"SELECT NOT EXISTS (SELECT 1 FROM customer_order_alert_jobs)")!=="t")
          throw new Error("Unexpected historical customer alert jobs before activation");
        if(query(compose,releaseRepresentativeCountsSql(76)).trim()!==snapshot.value?.counts?.trim())
          throw new Error("Customer alert migration altered production representative or notification counts");
      }
    },
    "start-api": async () => {
      replacementStarted = true;
      return run("docker", [...compose.args, "up", "--pull", "never", "--no-build", "-d", "--no-deps", "api"], {
        env: releaseComposeEnvironment(),
      });
    },
    "verify-api": async () => { await waitForApiContainer(compose, sha); verifyZappyPrivateRuntime(compose); },
    "start-platform-proxy": async () =>
      run(
        "docker",
        [...compose.args, "up", "--pull", "never", "--no-build", "-d", "--no-deps", "platform", "nginx"],
        { env: releaseComposeEnvironment() },
      ),
    smoke: async () => {
      const api = await waitFor("http://127.0.0.1:8081/api/healthz", sha);
      const home = await fetch("http://127.0.0.1:8081/");
      if (!home.ok)
        throw new Error("Production platform homepage smoke test failed");
      const publicCatalog = await requestLoopbackJsonWithHost(
        "http://127.0.0.1:8081/api/public/catalog",
        "myorder.fun",
      );
      if (!publicCatalog.ok)
        throw new Error(
          "Production MyOrder public catalogue smoke test failed",
        );
      const publicCatalogBody = publicCatalog.body;
      const activeTenants = Number(
        query(
          compose,
          "SELECT count(*) FROM tenants WHERE status='active'",
          {},
          PRODUCTION_SMOKE_DOCKER_CHECKS.activeTenantProjection,
        ),
      );
      if (activeTenants !== 1)
        throw new Error("Production public catalog tenant mapping is ambiguous");
      const eligiblePublicTotal = Number(query(compose, PUBLIC_CATALOG_ELIGIBLE_PRODUCTS_SQL, {},
        PRODUCTION_SMOKE_DOCKER_CHECKS.catalogueEligibilityProjection));
      if (!Number.isSafeInteger(eligiblePublicTotal) || eligiblePublicTotal <= 0)
        throw new Error("Production public catalog database eligibility projection is empty or invalid");
      const publicCatalogItems = assertPublicCatalogSmokePayload(publicCatalogBody, eligiblePublicTotal);
      const signIn = await fetch("http://127.0.0.1:8081/sign-in");
      const signInStatus = assertPlatformSmokeDocument(signIn, await signIn.text(), "sign-in");
      const pos = await fetch("http://127.0.0.1:8081/orders");
      const posStatus = assertPlatformSmokeDocument(pos, await pos.text(), "POS shell");
      const accessChecks = [
        ["authentication/orders", "/api/orders"],
        ["admin", "/api/admin/settings/paypal-status"],
        ["inventory", "/api/admin/inventory/movements"],
        ["catalogue-admin", "/api/admin/catalogue/products"],
      ];
      const accessResults = [];
      for (const [name, route] of accessChecks) {
        const response = await fetch(`http://127.0.0.1:8081${route}`);
        if (![401, 403].includes(response.status))
          throw new Error(
            `Unauthenticated production ${name} boundary did not reject access`,
          );
        accessResults.push(`${name}:${response.status}`);
      }
      const services = readSmokeComposeServiceInventory(compose);
      if (
        !services.includes("api") ||
        !services.includes("platform") ||
        !services.includes("nginx")
      )
        throw new Error("Production Compose health inventory is incomplete");
      const restarts = runSmokeDockerCheck(PRODUCTION_SMOKE_DOCKER_CHECKS.projectContainerInventory, [
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${PRODUCTION.project}`,
      ])
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const afterByService = new Map();
      for (const id of restarts) {
        const data = JSON.parse(runSmokeDockerCheck(
          PRODUCTION_SMOKE_DOCKER_CHECKS.containerMetadataInspection,
          ["inspect", id],
        ))[0];
        const service = data.Config.Labels?.["com.docker.compose.service"];
        if (
          data.Config.Labels?.["com.docker.compose.project"] !==
            PRODUCTION.project ||
          !["api", "db", "migrate", "nginx", "platform"].includes(service)
        )
          throw new Error(
            "Unexpected container appeared in the production Compose project",
          );
        afterByService.set(service, data);
        const prior = containerBaseline.get(service);
        if (
          data.State.OOMKilled ||
          (prior &&
            prior.id === id &&
            Number(data.RestartCount) !== Number(prior.restartCount)) ||
          ((!prior || prior.id !== id) && Number(data.RestartCount) !== 0)
        )
          throw new Error("Unexpected production container restart or OOM");
      }
      for (const service of ["api", "db", "migrate", "nginx", "platform"])
        if (!afterByService.has(service))
          throw new Error(
            `Production ${service} container is missing after rollout`,
          );
      if (
        afterByService.get("api").Image !== APPROVED_RELEASE.manifests.api ||
        afterByService.get("platform").Image !== APPROVED_RELEASE.manifests.platform ||
        afterByService.get("api").Config.Image !== approvedImageReference("api") ||
        afterByService.get("platform").Config.Image !== approvedImageReference("platform")
      )
        throw new Error("Production API/platform image digest mismatch");
      const recentLogs = readSmokeRecentServiceLogs(compose);
      const secretLikeLogEntries = (
        recentLogs.match(
          /(?:PAYPAL_CLIENT_SECRET|UBER_CLIENT_SECRET|SETTINGS_ENC_KEY|CLERK_SECRET_KEY|PRINT_BRIDGE_API_KEY|ZAPPY_AI_API_KEY)\s*[:=]\s*(?!\[REDACTED\])\S+|authorization\s*:\s*bearer\s+\S+/gi,
        ) ?? []
      ).length;
      if (secretLikeLogEntries)
        throw new Error(
          "Potential credential-bearing content detected in recent production logs",
        );
      const errorLogCount = (
        recentLogs.match(/\b(?:ERROR|FATAL|uncaught exception)\b/gi) ?? []
      ).length;
      console.log(
        `production smoke health_sha=${api.sha} homepage=${home.status} sign_in=${signInStatus} pos_shell=${posStatus} public_catalog_items=${publicCatalogItems} public_catalog_total=${eligiblePublicTotal} unauthenticated=${accessResults.join(",")} paypal=tenant-readiness-verified cash=not-mutated print_bridge=not-probed sanitized_log_errors=${errorLogCount} secret_like_log_entries=${secretLikeLogEntries} checks=health,homepage,sign_in,pos_shell,public_catalog_filter,auth,admin,inventory_read_gate,orders_read_gate,ledger,compose,restart,oom,log_review`,
      );
    },
  };
  if (command === "rehearsal") {
    console.log("production rehearsal step start=select-preserved-snapshot");
    const preservedSnapshot = await loadPreservedSnapshot(backupRoot);
    console.log(
      `production rehearsal step complete=select-preserved-snapshot archive=${path.basename(preservedSnapshot.archive)} sha256=${preservedSnapshot.digest}`,
    );
    console.log("production rehearsal step start=restore-rehearsal");
    const rehearsal = restoreSnapshotInIsolation(preservedSnapshot);
    console.log("production rehearsal step complete=restore-rehearsal");
    console.log(
      `production rehearsal result=passed release_sha=${sha} isolated=${rehearsal.isolated} migration_0077=${rehearsal.migration0077} migration_0078=${rehearsal.migration0078} migration_0079=${rehearsal.migration0079} migration_0080=${rehearsal.migration0080} migration_0081=${rehearsal.migration0081} migration_0082=${rehearsal.migration0082} migration_0083=${rehearsal.migration0083} ledger_rows=${rehearsal.ledgerRows}`,
    );
    return;
  }
  if (command === "preflight") {
    for (const name of ["validate", "verify-release-images", "validate-lineage", "verify-writer-inventory"]) {
      console.log(`production preflight step start=${name}`);
      await actions[name]();
      console.log(`production preflight step complete=${name}`);
    }
    console.log(`production preflight result=passed release_sha=${sha} migration_state=${migrationState}`);
    return;
  }
  try {
    await executeProductionSequence(actions);
  } catch (error) {
    if (mayRestoreRollbackApi({ apiStopAttempted, migrationStarted, replacementStarted }) && containerBaseline?.get("api")?.id) {
      const priorApiId = containerBaseline.get("api").id;
      const inspected = JSON.parse(run("docker", ["inspect", priorApiId]))[0];
      const priorIsBaseline=inspected.Image===PRODUCTION_BASELINE.apiImage && inspected.Config.Image===PRODUCTION_BASELINE.apiReference &&
        inspected.Config.Labels?.["org.opencontainers.image.revision"]===PRODUCTION_BASELINE.apiRevision;
      const priorIsApproved=inspected.Image===APPROVED_RELEASE.manifests.api && inspected.Config.Image===approvedImageReference("api") &&
        inspected.Config.Labels?.["org.opencontainers.image.revision"]===APPROVED_RELEASE.revisions.api;
      const disposition=customerAlertRollbackDisposition({apiStopAttempted,migrationStarted,replacementStarted,migrationBoundaryRows,priorIsBaseline,priorIsApproved});
      if (disposition==="forward-only" || inspected.Config.Labels?.["com.docker.compose.project"]!==PRODUCTION.project)
        throw new Error("Integrated failure requires forward-only recovery; no previous writer restarted");
      const priorNginxId = containerBaseline.get("nginx")?.id;
      const priorNginx = priorNginxId
        ? JSON.parse(run("docker", ["inspect", priorNginxId]))[0]
        : null;
      if (
        !priorNginx ||
        priorNginx.Config.Labels?.["com.docker.compose.project"] !==
          PRODUCTION.project ||
        priorNginx.Config.Labels?.["com.docker.compose.service"] !== "nginx"
      )
        throw new Error(
          "Pre-migration failure: original production ingress identity could not be verified; services remain stopped",
        );
      // Both FAQ/report-only candidate and baseline use the unchanged legacy payment
      // writer. No reviewed-v1 code is included; reverify stopped writers and
      // exact original ledger before restart. Reviewed releases use the SQL guard.
      assertLiveApiNotificationRollback(compose, inspected);
      if (!inspected.State?.Running) {
        const currentBoundary=validatePendingLineage(compose);
        if (currentBoundary.rows!==migrationBoundaryRows) throw new Error("Integrated migration boundary changed; no previous writer restarted");
        if (disposition==="restore-original-baseline" && APPROVED_REVIEWED_CHECKOUT_WRITER) verifyDigitalCheckoutDowngradeBeforeRestart(compose, containerBaseline);
        else {
          if (!sameWriterInventory(verifyWriterSet(compose), containerBaseline)) throw new Error("Production writer inventory changed before exact approved restart");
          stopAndVerifyWriters(compose,containerBaseline);
        }
      }
      if (!inspected.State?.Running) run("docker", ["start", priorApiId]);
      if (!priorNginx.State?.Running) run("docker", ["start", priorNginxId]);
      await waitFor("http://127.0.0.1:8081/api/healthz", disposition==="restore-original-baseline"?PRODUCTION_BASELINE.apiRevision:APPROVED_RELEASE.revisions.api);
      throw new Error(
        `Integrated deployment gate failed; restored the exact original API container (${error instanceof Error ? error.message : "unknown"})`,
      );
    }
    throw error;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname)
) {
  main().catch((error) => {
    console.error(
      `Production release refused/failed: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  });
}
