import axios from "axios";
import type { Result } from "@/pkgs/models/result";
import type { AlertContext } from "../types";

export interface AlertNotification {
  chainId: string;
  alertType: string;
  alertId: string;
  kind: "opened" | "closed" | "repeat";
  message: string;
  context: AlertContext;
}

export interface Notifier {
  send(notification: AlertNotification): Promise<Result<void, Error>>;
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * A failure that retrying cannot fix: the service rejected the request itself (4xx other than
 * 408 timeout / 429 rate limit - e.g. a deleted webhook, a revoked bot token, an unknown chat).
 * The dispatcher gives up on such a notification instead of retrying it forever.
 */
export class PermanentNotifyError extends Error {
  override name = "PermanentNotifyError";
}

/** Like toError, but classifies permanent HTTP rejections as PermanentNotifyError. */
export function toNotifyError(error: unknown): Error {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new PermanentNotifyError(`rejected with HTTP ${status}: ${error.message}`, {
        cause: error,
      });
    }
  }
  return toError(error);
}
