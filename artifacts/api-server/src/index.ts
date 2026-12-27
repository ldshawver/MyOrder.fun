import app from "./app";
import { logger } from "./lib/logger";
import { startFeedbackArchiveScheduler } from "./lib/feedbackArchiveScheduler";
import { startOrderNotificationWorker } from "./lib/orderNotifications";
import { startCustomerOrderAlertWorker } from "./lib/customerOrderAlerts";
import { startSupportEscalationWorker } from "./lib/supportEscalationNotifications";
import { assertWooCommerceExternalIntegrationPolicy } from "./lib/wooExternalPolicy";

assertWooCommerceExternalIntegrationPolicy();

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  startFeedbackArchiveScheduler();
  startOrderNotificationWorker();
  startCustomerOrderAlertWorker();
  startSupportEscalationWorker();
  logger.info({ port }, "Server listening");
});
