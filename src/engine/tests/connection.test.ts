import { rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { EngineConnection } from "../client";

// A fake engine that reads requests and never answers them (a hung engine).
async function silentServer(): Promise<{ path: string; server: Server; sockets: Socket[] }> {
  const path = join(tmpdir(), `cosmad_test_conn_${Date.now()}_${Math.random()}.sock`);
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("data", () => {});
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, server, sockets };
}

describe("EngineConnection failure handling", () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => cleanup?.());

  test("a request the engine never answers fails after the timeout instead of hanging", async () => {
    const { path, server } = await silentServer();
    const conn = await EngineConnection.connect(path, "writer", { requestTimeoutMs: 50 });
    cleanup = () => {
      conn.close();
      server.close();
      rmSync(path, { force: true });
    };

    const r = await conn.forChain("c", "bft").latestBlockHeight();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.message).toMatch(/latestBlockHeight' timed out after 50ms/);
  });

  test("a dropped connection fails pending and later requests, and reports it once", async () => {
    const { path, server, sockets } = await silentServer();
    const conn = await EngineConnection.connect(path, "writer", { requestTimeoutMs: 0 });
    const reasons: string[] = [];
    conn.onUnexpectedClose((reason) => reasons.push(reason));
    cleanup = () => {
      server.close();
      rmSync(path, { force: true });
    };

    const db = conn.forChain("c", "bft");
    const pending = db.latestBlockHeight();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const s of sockets) s.destroy(); // engine goes away

    const r = await pending;
    expect(!r.ok && r.error.message).toMatch(/engine connection closed/);
    const later = await db.latestBlockHeight();
    expect(later.ok).toBe(false);
    expect(reasons).toEqual(["engine connection closed"]);
  });

  test("close() is not reported as an unexpected close", async () => {
    const { path, server } = await silentServer();
    const conn = await EngineConnection.connect(path, "writer");
    const reasons: string[] = [];
    conn.onUnexpectedClose((reason) => reasons.push(reason));
    cleanup = () => {
      server.close();
      rmSync(path, { force: true });
    };
    conn.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reasons).toEqual([]);
  });
});
