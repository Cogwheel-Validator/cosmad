import { createConnection, type Socket } from "node:net";
import {
  BlockWindowStats,
  type ChainSignatureStats,
  DailyBlockStats,
} from "../pkgs/database/analytics";
import type { AlertStateChange, IApiReadDb, IWriteDb } from "../pkgs/database/interfaces";
import type {
  Alert,
  Block,
  NotificationOutbox,
  ValidatorInactivity,
} from "../pkgs/database/tables";
import type { Result } from "../pkgs/models/result";
import {
  alertStateChangeToWire,
  alertToWire,
  blockToWire,
  type chainType,
  type EngineOps,
  type EngineRequestBody,
  type EngineResponse,
  type EngineRole,
  inactivityToWire,
  notificationToWire,
  type ResultOf,
  wireToAlert,
  wireToBlock,
  wireToChainSignatureStats,
  wireToInactivity,
  wireToNotification,
} from "./protocol";
import { onLines, sendLine } from "./socket";

function toResult<K extends keyof EngineOps, T>(
  response: EngineResponse,
  map: (value: ResultOf<K>) => T,
): Result<T, Error> {
  if (!response.body.ok) return { ok: false, error: new Error(response.body.error) };
  // response.value is `unknown` on the wire (JSON has no type info), but the caller always
  // passes the K that matches the request it sent, so this cast is sound in practice.
  return { ok: true, value: map(response.body.value as ResultOf<K>) };
}

/**
 * One socket connection to the engine, shared across every chain a process
 * cares about - EngineClient (below) is a lightweight per-chain view over it.
 */
/** Options for EngineConnection.connect. */
export interface EngineConnectionOptions {
  /**
   * How long a request may wait for the engine's answer before it fails with a timeout error
   * (0 disables the timeout). Without one, a hung engine would leave every caller waiting forever:
   * a chain worker would never finish its poll and so never poll again. Note a timed-out request
   * may still be carried out by the engine later.
   */
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

interface PendingRequest {
  resolve: (response: EngineResponse) => void;
  timer: NodeJS.Timeout | undefined;
}

export class EngineConnection {
  private socket: Socket;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private requestTimeoutMs: number;
  // Set once the socket is gone: every pending and later request then fails with this reason.
  private closedReason: string | undefined;
  private closing = false;
  private closeListeners: Array<(reason: string) => void> = [];

  private constructor(socket: Socket, options: EngineConnectionOptions) {
    this.socket = socket;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    onLines(socket, (line) => {
      const response = JSON.parse(line) as EngineResponse;
      const entry = this.pending.get(response.id);
      if (entry) {
        this.pending.delete(response.id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(response);
      }
    });
    socket.on("error", (err) => this.markClosed(`engine connection error: ${err.message}`));
    socket.on("close", () => this.markClosed("engine connection closed"));
  }

  public static async connect(
    socketPath: string,
    role: EngineRole,
    options: EngineConnectionOptions = {},
  ): Promise<EngineConnection> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(socketPath);
      s.once("connect", () => {
        s.off("error", reject);
        resolve(s);
      });
      s.once("error", reject);
    });
    const connection = new EngineConnection(socket, options);
    sendLine(socket, { type: "hello", role });
    return connection;
  }

  /**
   * Registers a listener called once if the connection goes away without close() having been
   * called (engine crashed, socket error).
   */
  public onUnexpectedClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  private markClosed(reason: string): void {
    if (this.closedReason != null) return;
    this.closedReason = reason;
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve({ id, body: { ok: false, error: reason } });
    }
    this.pending.clear();
    if (!this.closing) for (const listener of this.closeListeners) listener(reason);
  }

  public forChain(chainId: string, chainType: chainType): EngineClient {
    return new EngineClient(this, chainId, chainType);
  }

  /**
   * forApiChain returns an IApiReadDb view of the chain, suitable for the API process. It also
   * carries the full chainId-to-chainType map so its chain-agnostic overview methods can decode
   * any chain's blocks, not just its own.
   * @param chainId unique chain id
   * @param chainTypes a map of every known chainId to its chainType
   * @returns an IApiReadDb view of the chain
   */
  public forApiChain(chainId: string, chainTypes: Map<string, chainType>): IApiReadDb {
    return new ApiEngineClient(this, chainId, chainTypes);
  }

  public request(body: EngineRequestBody): Promise<EngineResponse> {
    const id = this.nextId++;
    if (this.closedReason != null) {
      return Promise.resolve({ id, body: { ok: false, error: this.closedReason } });
    }
    return new Promise((resolve) => {
      const timer =
        this.requestTimeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return;
              resolve({
                id,
                body: {
                  ok: false,
                  error: `engine request '${body.type}' timed out after ${this.requestTimeoutMs}ms`,
                },
              });
            }, this.requestTimeoutMs)
          : undefined;
      this.pending.set(id, { resolve, timer });
      sendLine(this.socket, { id, body });
    });
  }

  public close(): void {
    this.closing = true;
    this.socket.end();
  }
}

/** Per-chain facade implementing IWriteDb over a shared EngineConnection. */
export class EngineClient implements IWriteDb {
  constructor(
    private connection: EngineConnection,
    private chainId: string,
    private chainType: chainType,
  ) {}

  public async appendBlocks(blocks: Block[]): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "appendBlocks",
      chainId: this.chainId,
      blocks: blocks.map((b) => blockToWire(b, this.chainType)),
    });
    return toResult(response, () => undefined);
  }

  public async insertBlocks(blocks: Block[]): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "insertBlocks",
      chainId: this.chainId,
      blocks: blocks.map((b) => blockToWire(b, this.chainType)),
    });
    return toResult(response, () => undefined);
  }

  public async latestBlock(): Promise<Result<Block | null, Error>> {
    const response = await this.connection.request({
      type: "latestBlock",
      chainId: this.chainId,
      chainType: this.chainType,
    });
    return toResult<"latestBlock", Block | null>(response, (value) =>
      value ? wireToBlock(value, this.chainType) : null,
    );
  }

  public async latestBlockHeight(): Promise<Result<bigint | null, Error>> {
    const response = await this.connection.request({
      type: "latestBlockHeight",
      chainId: this.chainId,
    });
    return toResult<"latestBlockHeight", bigint | null>(response, (value) =>
      value != null ? BigInt(value) : null,
    );
  }

  public async insertAlert(alert: Alert): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "insertAlert",
      chainId: this.chainId,
      alert: alertToWire(alert),
    });
    return toResult(response, () => undefined);
  }

  public async getAlert(alertKey: string): Promise<Result<Alert | null, Error>> {
    const response = await this.connection.request({
      type: "getAlert",
      chainId: this.chainId,
      alertKey,
    });
    return toResult<"getAlert", Alert | null>(response, (value) =>
      value ? wireToAlert(value) : null,
    );
  }

  public async getUnclosedAlerts(limit: number, page: number): Promise<Result<Alert[], Error>> {
    const response = await this.connection.request({
      type: "getUnclosedAlerts",
      chainId: this.chainId,
      limit,
      page,
    });
    return toResult<"getUnclosedAlerts", Alert[]>(response, (value) => value.map(wireToAlert));
  }

  public async closeAlert(alertId: string, closedAt: Date): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "closeAlert",
      chainId: this.chainId,
      alertId,
      closedAt: closedAt.toISOString(),
    });
    return toResult(response, () => undefined);
  }

  public async touchAlertNotified(
    alertId: string,
    notifiedAt: Date,
    repeatCount: number,
  ): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "touchAlertNotified",
      chainId: this.chainId,
      alertId,
      notifiedAt: notifiedAt.toISOString(),
      repeatCount,
    });
    return toResult(response, () => undefined);
  }

  public async enqueueNotifications(items: NotificationOutbox[]): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "enqueueNotifications",
      chainId: this.chainId,
      items: items.map(notificationToWire),
    });
    return toResult(response, () => undefined);
  }

  public async applyAlertEvent(
    change: AlertStateChange,
    notifications: NotificationOutbox[],
  ): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "applyAlertEvent",
      chainId: this.chainId,
      change: alertStateChangeToWire(change),
      items: notifications.map(notificationToWire),
    });
    return toResult(response, () => undefined);
  }

  public async getPendingNotifications(
    limit: number,
  ): Promise<Result<NotificationOutbox[], Error>> {
    const response = await this.connection.request({
      type: "getPendingNotifications",
      chainId: this.chainId,
      limit,
    });
    return toResult<"getPendingNotifications", NotificationOutbox[]>(response, (value) =>
      value.map(wireToNotification),
    );
  }

  public async markNotificationDelivered(
    id: string,
    deliveredAt: Date,
    note?: string,
  ): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "markNotificationDelivered",
      chainId: this.chainId,
      id,
      deliveredAt: deliveredAt.toISOString(),
      ...(note != null ? { note } : {}),
    });
    return toResult(response, () => undefined);
  }

  public async markNotificationFailed(
    id: string,
    failedRounds: number,
    nextAttemptAt: Date,
    error: string,
  ): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "markNotificationFailed",
      chainId: this.chainId,
      id,
      failedRounds,
      nextAttemptAt: nextAttemptAt.toISOString(),
      error,
    });
    return toResult(response, () => undefined);
  }

  public async pruneNotifications(before: Date): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "pruneNotifications",
      chainId: this.chainId,
      before: before.toISOString(),
    });
    return toResult(response, () => undefined);
  }

  public async getBlockByHeight(height: bigint): Promise<Result<Block | null, Error>> {
    const response = await this.connection.request({
      type: "getBlockByHeight",
      chainId: this.chainId,
      blockHeight: height.toString(),
      chainType: this.chainType,
    });
    return toResult<"getBlockByHeight", Block | null>(response, (value) =>
      value ? wireToBlock(value, this.chainType) : null,
    );
  }

  public async getBlockByRange(
    startHeight: bigint,
    endHeight: bigint,
  ): Promise<Result<Block[], Error>> {
    const response = await this.connection.request({
      type: "getBlockByRange",
      chainId: this.chainId,
      startHeight: startHeight.toString(),
      endHeight: endHeight.toString(),
      chainType: this.chainType,
    });
    return toResult<"getBlockByRange", Block[]>(response, (value) =>
      value.map((v) => wireToBlock(v, this.chainType)),
    );
  }

  public async insertInactivity(period: ValidatorInactivity): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "insertInactivity",
      chainId: this.chainId,
      period: inactivityToWire(period),
    });
    return toResult(response, () => undefined);
  }

  public async endInactivity(
    startHeight: bigint,
    endHeight: bigint,
    endTime: Date,
  ): Promise<Result<void, Error>> {
    const response = await this.connection.request({
      type: "endInactivity",
      chainId: this.chainId,
      startHeight: startHeight.toString(),
      endHeight: endHeight.toString(),
      endTime: endTime.toISOString(),
    });
    return toResult(response, () => undefined);
  }

  public async getOpenInactivity(): Promise<Result<ValidatorInactivity | null, Error>> {
    const response = await this.connection.request({
      type: "getOpenInactivity",
      chainId: this.chainId,
    });
    return toResult<"getOpenInactivity", ValidatorInactivity | null>(response, (value) =>
      value ? wireToInactivity(value) : null,
    );
  }

  public async getInactivityHistory(limit: number): Promise<Result<ValidatorInactivity[], Error>> {
    const response = await this.connection.request({
      type: "getInactivityHistory",
      chainId: this.chainId,
      limit,
    });
    return toResult<"getInactivityHistory", ValidatorInactivity[]>(response, (value) =>
      value.map(wireToInactivity),
    );
  }

  public async getBlockStats(
    startHeight: bigint,
    endHeight: bigint,
  ): Promise<Result<BlockWindowStats, Error>> {
    const response = await this.connection.request({
      type: "getBlockStats",
      chainId: this.chainId,
      startHeight: startHeight.toString(),
      endHeight: endHeight.toString(),
    });
    return toResult<"getBlockStats", BlockWindowStats>(
      response,
      (value) => new BlockWindowStats(value.total, value.missed),
    );
  }

  public async getChainSignedPercentage(
    days: number,
  ): Promise<Result<ChainSignatureStats | null, Error>> {
    const response = await this.connection.request({
      type: "getChainSignedPercentage",
      chainId: this.chainId,
      days,
    });
    return toResult<"getChainSignedPercentage", ChainSignatureStats | null>(response, (value) =>
      value ? wireToChainSignatureStats(value) : null,
    );
  }

  public async getDailySignedStats(days: number): Promise<Result<DailyBlockStats[], Error>> {
    const response = await this.connection.request({
      type: "getDailySignedStats",
      chainId: this.chainId,
      days,
    });
    return toResult<"getDailySignedStats", DailyBlockStats[]>(response, (value) =>
      value.map((v) => new DailyBlockStats(v.date, v.total, v.missed)),
    );
  }

  /** Warning: the underlying socket is shared across chains, so call EngineConnection.close() only once. */
  public close(): void {}
}

// ApiEngineClient is an IApiReadDb view of the chain, suitable for the API process.
// It should provide a class, that has less exposure than EngineClient, no write methods
// and there shouldn't be any way to call write methods on it. It also carries the full
// chainId-to-chainType map so its chain-agnostic overview methods can decode any chain's
// blocks, covering every chain in one request instead of one per chain.
export class ApiEngineClient implements IApiReadDb {
  private client: EngineClient;

  constructor(
    private connection: EngineConnection,
    chainId: string,
    private chainTypes: Map<string, chainType>,
  ) {
    // biome-ignore lint/style/noNonNullAssertion: <chainId is always a key of chainTypes - both come from config.chains>
    this.client = new EngineClient(connection, chainId, chainTypes.get(chainId)!);
  }

  public latestBlock(): Promise<Result<Block | null, Error>> {
    return this.client.latestBlock();
  }

  public latestBlockHeight(): Promise<Result<bigint | null, Error>> {
    return this.client.latestBlockHeight();
  }

  public getAlert(alertKey: string): Promise<Result<Alert | null, Error>> {
    return this.client.getAlert(alertKey);
  }

  public getUnclosedAlerts(limit: number, page: number): Promise<Result<Alert[], Error>> {
    return this.client.getUnclosedAlerts(limit, page);
  }

  public getChainSignedPercentage(
    days: number,
  ): Promise<Result<ChainSignatureStats | null, Error>> {
    return this.client.getChainSignedPercentage(days);
  }

  public getDailySignedStats(days: number): Promise<Result<DailyBlockStats[], Error>> {
    return this.client.getDailySignedStats(days);
  }

  public getBlockByHeight(height: bigint): Promise<Result<Block | null, Error>> {
    return this.client.getBlockByHeight(height);
  }

  public getBlockByRange(start: bigint, end: bigint): Promise<Result<Block[], Error>> {
    return this.client.getBlockByRange(start, end);
  }

  public async getOverviewLatestBlocks(): Promise<Result<Map<string, Block>, Error>> {
    const response = await this.connection.request({ type: "getOverviewLatestBlocks" });
    return toResult<"getOverviewLatestBlocks", Map<string, Block>>(response, (entries) => {
      const map = new Map<string, Block>();
      for (const entry of entries) {
        const chainType = this.chainTypes.get(entry.chainId);
        if (chainType) map.set(entry.chainId, wireToBlock(entry.block, chainType));
      }
      return map;
    });
  }

  public async getOverviewDailyStats(
    days: number,
  ): Promise<Result<Map<string, DailyBlockStats[]>, Error>> {
    const response = await this.connection.request({ type: "getOverviewDailyStats", days });
    return toResult<"getOverviewDailyStats", Map<string, DailyBlockStats[]>>(
      response,
      (entries) => {
        const map = new Map<string, DailyBlockStats[]>();
        for (const entry of entries) {
          map.set(
            entry.chainId,
            entry.daily.map((d) => new DailyBlockStats(d.date, d.total, d.missed)),
          );
        }
        return map;
      },
    );
  }

  /** Warning: the underlying socket is shared across chains, so call EngineConnection.close() only once. */
  public close(): void {}
}
