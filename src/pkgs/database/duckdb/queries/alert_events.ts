import type { DuckDBConnection } from "@duckdb/node-api";
import type { Logger } from "pino";
import type { Result } from "../../../models/result";
import type { AlertStateChange } from "../../interfaces";
import type { NotificationOutbox } from "../../tables";
import { toError } from "../errors";
import { withTransaction } from "../transaction";
import { runCloseAlert, runInsertAlert, runTouchAlertNotified } from "./alerts";
import { runInsertNotifications } from "./outbox";

/**
 * Applies an alert's state change and queues its notifications in one transaction: either both
 * happen or neither does. If this fails, the evaluator sees the old state on the next poll and
 * produces the same event again, so nothing is lost and nothing is queued twice.
 * `conn` must be reserved for transactions (see withTransaction).
 */
export async function applyAlertEvent(
  conn: DuckDBConnection,
  log: Logger,
  change: AlertStateChange,
  notifications: NotificationOutbox[],
): Promise<Result<void, Error>> {
  try {
    await withTransaction(conn, async () => {
      switch (change.kind) {
        case "open":
          await runInsertAlert(conn, change.alert);
          break;
        case "close":
          await runCloseAlert(conn, change.alertId, change.closedAt);
          break;
        case "repeat":
          await runTouchAlertNotified(conn, change.alertId, change.notifiedAt, change.repeatCount);
          break;
      }
      await runInsertNotifications(conn, notifications);
    });
    return { ok: true, value: undefined };
  } catch (error) {
    log.error("Error applying alert event (%s): %s", change.kind, error);
    return { ok: false, error: toError(error) };
  }
}
