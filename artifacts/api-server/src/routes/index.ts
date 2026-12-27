import { Router, type IRouter } from "express";
import webhooksRouter from "./webhooks";
import supportChatRouter from "./support-chat";
import zappyCampaignsRouter from "./zappy-campaigns";
import zappyKnowledgeRouter from "./zappy-knowledge";
import usersRouter from "./users";
import onboardingRouter from "./onboarding";
import tenantsRouter from "./tenants";
import catalogRouter from "./catalog";
import catalogueProductsRouter from "./catalogue-products";
import catalogueInventoryReconciliationRouter from "./catalogue-inventory-reconciliation";
import ordersRouter from "./orders";
import speedOrderRouter from "./speed-order";
import auditRouter from "./audit";
import notificationsRouter from "./notifications";
import adminRouter from "./admin";
import aiRouter from "./ai";
import paymentsRouter from "./payments";
import paypalPaymentsRouter from "./paypal-payments";
import shiftsRouter from "./shifts";
import shiftQueueRouter from "./shift-queue";
import printRouter from "./print";
import adminPrintersRouter from "./admin-printers";
import printingRouter from "./printing";
import importRouter from "./import";
import settingsRouter from "./settings";
import orderNotificationSettingsRouter from "./order-notification-settings";
import tenantSettingsRouter from "./tenant-settings";
import woocommerceRouter from "./woocommerce";
import inventoryRouter from "./inventory";
import inventoryFloorRouter from "./inventoryFloor";
import sessionRouter from "./session";
import feedbackRouter from "./feedback";
import integrationsRouter from "./integrations";
import creditsRouter from "./credits";
import reportsRouter from "./reports";
import visualEditorRouter from "./visual-editor";
import rolePermissionsRouter from "./role-permissions";
import privacyRouter from "./privacy";
import pwaPushRouter from "./pwa-push";
import taxConfigurationsRouter from "./tax-configurations";
import printBridgeDiscoveryRouter from "./print-bridge-discovery";
import returnsRouter from "./returns";
import publicBrandingRouter from "./public-branding";
import publicCatalogRouter from "./public-catalog";
import uberDirectWebhooksRouter from "./uber-direct-webhooks";
import wooCommerceWebhooksRouter from "./woocommerce-webhooks";

const router: IRouter = Router();

router.use(webhooksRouter);
router.use(uberDirectWebhooksRouter);
router.use(wooCommerceWebhooksRouter);
// Provider webhooks must reach their own signature verifier before any
// unrelated router-wide customer authentication middleware.
router.use(paypalPaymentsRouter);
router.use(publicBrandingRouter);
router.use(publicCatalogRouter);
router.use(printBridgeDiscoveryRouter);
router.use(onboardingRouter);
router.use(supportChatRouter);
// Scoped before legacy path-less approval gates; only approved self-service recipients can claim.
router.use(zappyCampaignsRouter);
router.use(zappyKnowledgeRouter);
router.use(usersRouter);
// Own feedback and store credit must run before the path-less provenance
// gates on catalogue, settings, and shifts. Those gates were answering 403
// for /api/feedback and /api/credits/me before either router was reached.
router.use(feedbackRouter);
router.use(creditsRouter);
router.use(tenantsRouter);
router.use(catalogRouter);
router.use(catalogueProductsRouter);
router.use(catalogueInventoryReconciliationRouter);
router.use(speedOrderRouter);
router.use(ordersRouter);
// Customer credit payment is part of checkout. Its guard is scoped to
// /payments, so mount it before routers that install path-less approval
// gates (returns, notifications, settings, ...) which would otherwise reject
// customer payment requests first.
router.use(paymentsRouter);
router.use(returnsRouter);
router.use(notificationsRouter);
router.use(settingsRouter);
router.use(orderNotificationSettingsRouter);
router.use(tenantSettingsRouter);
router.use(shiftsRouter);
router.use(shiftQueueRouter);
router.use(aiRouter);
router.use(printRouter);
router.use(printingRouter);
router.use(adminPrintersRouter);
router.use(importRouter);
router.use(woocommerceRouter);
router.use(inventoryFloorRouter);
router.use(inventoryRouter);
router.use(sessionRouter);
router.use(integrationsRouter);
router.use(reportsRouter);
router.use(taxConfigurationsRouter);
router.use(visualEditorRouter);
router.use(rolePermissionsRouter);
router.use(privacyRouter);
router.use(pwaPushRouter);
// These legacy routers install router-wide admin role middleware. Keep them
// last so an unrelated route owned by a later module (for example inventory,
// printers, or role permissions) is not rejected before Express can match it.
router.use(auditRouter);
router.use(adminRouter);

export default router;
