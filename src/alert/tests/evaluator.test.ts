import { describe, expect, test } from "vitest";
import { BlockWindowStats } from "@/pkgs/database/analytics";
import { Alert, Block } from "@/pkgs/database/tables";
import { AlertEvaluator } from "..";
import type { ValidatorStatus } from "../types";

const CHAIN_ID = "test-chain";

// A chain tip that was just produced - never stalled.
const freshTip = { height: 1n, time: new Date() };

function block(height: number, signed: number, time = new Date()): Block {
  return new Block({
    chainId: CHAIN_ID,
    height: BigInt(height),
    hash: "AA",
    time,
    signed,
    signature: undefined,
    chainType: "bft",
  });
}

function openAlert(alertType: string): Alert {
  return new Alert({
    alertId: `open-${alertType}`,
    chainId: CHAIN_ID,
    alertType,
    openedAt: new Date(Date.now() - 60_000),
  });
}

function baseConfig() {
  return {
    alertIfInactive: false,
    stalledAlert: { enabled: false, stalledThreshold: 999_999 },
    consecutiveMissAlert: { enabled: false, threshold: 3, repeat: false, repeatInterval: 0 },
    percentageMissedBlocksAlert: { enabled: true, threshold: 10, repeat: false },
  };
}

describe("AlertEvaluator.checkPercentageMiss via evaluate()", () => {
  test("breaches using pre-aggregated windowStats, not the tailBlocks array", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, baseConfig());
    const tailBlocks = [block(1, 1)];
    const windowStats = new BlockWindowStats(100, 20); // 20% missed, >= 10% threshold

    const events = evaluator.evaluate(tailBlocks, 3, windowStats, [], undefined, freshTip);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("open");
    expect(events[0]?.alert.alertType).toBe("percentage_miss");
    expect(events[0]?.context).toEqual({
      latestBlockHeight: "1",
      latestBlockTime: tailBlocks[0]?.time,
      windowTotal: 100,
      windowMissed: 20,
      windowMissedPercent: 20,
      threshold: 10,
    });
  });

  test("does not breach when the missed ratio is under threshold", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, baseConfig());
    const windowStats = new BlockWindowStats(100, 5); // 5% missed, < 10% threshold

    const events = evaluator.evaluate([block(1, 1)], 3, windowStats, [], undefined, freshTip);
    expect(events).toHaveLength(0);
  });

  test("a window below minWindowBlocks (fresh start) neither opens nor closes", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, baseConfig());
    // 1 missed out of 2 = 50%, but far below the default 100-block minimum.
    expect(
      evaluator.evaluate([block(1, 0)], 3, new BlockWindowStats(2, 1), [], undefined, freshTip),
    ).toHaveLength(0);
    const open = openAlert("percentage_miss");
    expect(
      evaluator.evaluate([block(1, 1)], 3, new BlockWindowStats(2, 0), [open], undefined, freshTip),
    ).toHaveLength(0);
  });

  test("minWindowBlocks is configurable and capped at the signing window size", () => {
    const cfg = baseConfig();
    const custom = new AlertEvaluator(CHAIN_ID, {
      ...cfg,
      percentageMissedBlocksAlert: { ...cfg.percentageMissedBlocksAlert, minWindowBlocks: 10 },
    });
    expect(
      custom.evaluate([block(1, 0)], 3, new BlockWindowStats(10, 5), [], undefined, freshTip),
    ).toHaveLength(1);
    // Signing window of 50 blocks: the default 100 minimum could never be reached, cap to 50.
    const smallWindow = new AlertEvaluator(CHAIN_ID, cfg, 50);
    expect(
      smallWindow.evaluate([block(1, 0)], 3, new BlockWindowStats(50, 10), [], undefined, freshTip),
    ).toHaveLength(1);
  });

  test("total = 0 (no eligible blocks) never breaches", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, baseConfig());
    const windowStats = new BlockWindowStats(0, 0);

    const events = evaluator.evaluate([block(1, 1)], 3, windowStats, [], undefined, freshTip);
    expect(events).toHaveLength(0);
  });
});

describe("AlertEvaluator.checkStalled via evaluate()", () => {
  const cfg = () => ({
    ...baseConfig(),
    percentageMissedBlocksAlert: { enabled: false, threshold: 10, repeat: false },
    stalledAlert: { enabled: true, stalledThreshold: 60 },
  });

  test("does not fire while the chain tip is recent, even with a stale stored block (backfill)", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, cfg());
    const staleBlock = block(1, 1, new Date(Date.now() - 3_600_000)); // 1h old
    const windowStats = new BlockWindowStats(0, 0);

    const events = evaluator.evaluate([staleBlock], 3, windowStats, [], undefined, freshTip);
    expect(events).toHaveLength(0);
  });

  test("does not fire with no stored blocks at all (fresh start) while the tip is recent", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, cfg());
    const events = evaluator.evaluate([], 3, new BlockWindowStats(0, 0), [], undefined, freshTip);
    expect(events).toHaveLength(0);
  });

  test("fires once the chain tip is older than the threshold", () => {
    const evaluator = new AlertEvaluator(CHAIN_ID, cfg());
    const staleTip = { height: 1n, time: new Date(Date.now() - 3_600_000) };
    const windowStats = new BlockWindowStats(0, 0);

    const events = evaluator.evaluate([block(1, 1)], 3, windowStats, [], undefined, staleTip);
    expect(events).toHaveLength(1);
    expect(events[0]?.alert.alertType).toBe("stalled");
    expect(events[0]?.context.latestBlockHeight).toBe("1");
  });
});

describe("AlertEvaluator.checkConsecutiveMiss via evaluate()", () => {
  test("uses only the trailing consecutiveMissThreshold blocks from tailBlocks (ascending order)", () => {
    const cfg = {
      ...baseConfig(),
      percentageMissedBlocksAlert: { enabled: false, threshold: 10, repeat: false },
      consecutiveMissAlert: { enabled: true, threshold: 3, repeat: false, repeatInterval: 0 },
    };
    const evaluator = new AlertEvaluator(CHAIN_ID, cfg);
    // Oldest first, most recent last - last 3 are all missed.
    const tailBlocks = [block(1, 1), block(2, 1), block(3, 0), block(4, 0), block(5, 0)];
    const windowStats = new BlockWindowStats(0, 0);

    const events = evaluator.evaluate(tailBlocks, 3, windowStats, [], undefined, freshTip);
    expect(events).toHaveLength(1);
    expect(events[0]?.alert.alertType).toBe("consecutive_miss");
  });
});

describe("AlertEvaluator.checkConsecutiveMiss with incomplete data", () => {
  const cfg = {
    ...baseConfig(),
    percentageMissedBlocksAlert: { enabled: false, threshold: 10, repeat: false },
    consecutiveMissAlert: { enabled: true, threshold: 3, repeat: false, repeatInterval: 0 },
  };
  const evaluate = (tail: Block[], open: Alert[] = []) =>
    new AlertEvaluator(CHAIN_ID, cfg).evaluate(
      tail,
      3,
      new BlockWindowStats(0, 0),
      open,
      undefined,
      freshTip,
    );

  test("an empty tail (blocks not stored) does not close an open alert", () => {
    expect(evaluate([], [openAlert("consecutive_miss")])).toHaveLength(0);
  });

  test("a streak cut short by a missing height leaves the state as it is", () => {
    // 10 and 11 missed, 9 not stored: the streak may be 3+ long, or not.
    expect(
      evaluate([block(8, 0), block(10, 0), block(11, 0)], [openAlert("consecutive_miss")]),
    ).toHaveLength(0);
    expect(evaluate([block(8, 0), block(10, 0), block(11, 0)])).toHaveLength(0);
  });

  test("a signed block ends the streak and closes the alert, even with gaps further back", () => {
    const events = evaluate(
      [block(8, 0), block(10, 0), block(11, 1)],
      [openAlert("consecutive_miss")],
    );
    expect(events.map((e) => e.kind)).toEqual(["close"]);
  });

  test("threshold misses in a row open the alert", () => {
    const events = evaluate([block(9, 0), block(10, 0), block(11, 0)]);
    expect(events.map((e) => e.kind)).toEqual(["open"]);
  });
});

describe("AlertEvaluator validator status alerts", () => {
  const cfg = () => ({
    ...baseConfig(),
    alertIfInactive: true,
    percentageMissedBlocksAlert: { enabled: false, threshold: 10, repeat: false },
  });
  const status = (over: Partial<ValidatorStatus>): ValidatorStatus => ({
    height: 10n,
    time: new Date(),
    active: false,
    jailed: false,
    permanent: false,
    bondStatus: "BOND_STATUS_UNBONDED",
    ...over,
  });
  const open = (alertType: string) =>
    new Alert({ alertId: Alert.generateId(), chainId: CHAIN_ID, alertType, openedAt: new Date() });
  const run = (s: ValidatorStatus | undefined, openAlerts: Alert[] = []) =>
    new AlertEvaluator(CHAIN_ID, cfg())
      .evaluate([], 3, new BlockWindowStats(0, 0), openAlerts, s, freshTip)
      .map((e) => `${e.kind}:${e.alert.alertType}`);

  test("out of the active set without a jail -> inactive", () => {
    expect(run(status({}))).toEqual(["open:inactive"]);
  });

  test("jailed -> jailed, tombstoned -> tombstoned", () => {
    expect(run(status({ jailed: true }))).toEqual(["open:jailed"]);
    expect(run(status({ jailed: true, permanent: true }))).toEqual(["open:tombstoned"]);
  });

  test("a change of reason closes the old alert and opens the new one", () => {
    expect(run(status({ jailed: true, permanent: true }), [open("jailed")])).toEqual([
      "close:jailed",
      "open:tombstoned",
    ]);
  });

  test("back in the active set closes whichever status alert is open", () => {
    expect(
      run(status({ active: true, bondStatus: "BOND_STATUS_BONDED" }), [open("jailed")]),
    ).toEqual(["close:jailed"]);
  });

  test("an unknown status (REST down) leaves an open alert alone", () => {
    expect(run(undefined, [open("jailed")])).toEqual([]);
  });
});

describe("AlertEvaluator.evaluateEndpoints", () => {
  const evaluator = (endpointDownAlertAfter = 0) =>
    new AlertEvaluator(CHAIN_ID, { ...baseConfig(), endpointDownAlertAfter });
  const rpc = (url: string, healthy: boolean | undefined, alertIfDown = true) => ({
    kind: "rpc" as const,
    url,
    alertIfDown,
    healthy,
    reason: "unreachable",
  });
  const openDown = (url: string) =>
    new Alert({
      alertId: Alert.generateId(),
      chainId: CHAIN_ID,
      alertType: "rpc_down",
      subject: url,
      openedAt: new Date(),
    });

  test("one alert per down endpoint with alertIfDown, carrying the URL as subject", () => {
    const events = evaluator().evaluateEndpoints(
      [rpc("http://a", false), rpc("http://b", false), rpc("http://c", false, false)],
      [],
    );
    expect(events.map((e) => `${e.kind}:${e.alert.alertType}:${e.alert.subject}`)).toEqual([
      "open:rpc_down:http://a",
      "open:rpc_down:http://b",
    ]);
  });

  test("closes when healthy again or removed from config, ignores not-yet-checked endpoints", () => {
    const events = evaluator().evaluateEndpoints(
      [rpc("http://a", true), rpc("http://b", undefined)],
      [openDown("http://a"), openDown("http://b"), openDown("http://gone")],
    );
    expect(events.map((e) => `${e.kind}:${e.alert.subject}`)).toEqual([
      "close:http://a",
      "close:http://gone",
    ]);
  });

  test("waits endpointDownAlertAfter of continuous failure before opening", () => {
    const ev = evaluator(180);
    const at = (s: number) => new Date(1_000_000 + s * 1000);
    const run = (healthy: boolean, s: number) =>
      ev.evaluateEndpoints([rpc("http://a", healthy)], [], at(s)).map((e) => e.kind);

    expect(run(false, 0)).toEqual([]);
    expect(run(false, 179)).toEqual([]);
    // Recovery resets the timer.
    expect(run(true, 200)).toEqual([]);
    expect(run(false, 300)).toEqual([]);
    expect(run(false, 479)).toEqual([]);
    expect(run(false, 480)).toEqual(["open"]);
  });

  test("defaults to 3 minutes when unset", () => {
    const ev = new AlertEvaluator(CHAIN_ID, baseConfig());
    const t0 = new Date(1_000_000);
    expect(ev.evaluateEndpoints([rpc("http://a", false)], [], t0)).toEqual([]);
    const t1 = new Date(t0.getTime() + 180_000);
    expect(ev.evaluateEndpoints([rpc("http://a", false)], [], t1).map((e) => e.kind)).toEqual([
      "open",
    ]);
  });
});
