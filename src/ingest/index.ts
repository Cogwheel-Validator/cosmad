import type { Logger } from "pino";
import type { IWriteDb } from "@/pkgs/database/interfaces";
import type { Block } from "@/pkgs/database/tables";
import logger from "@/pkgs/logger";
import type { Result } from "@/pkgs/models/result";

export class IngestLayer {
  private log: Logger;

  constructor(
    private db: IWriteDb,
    chainId: string,
  ) {
    this.log = logger.child({ module: `IngestLayer:${chainId}` });
  }

  async ingestBlocks(blocks: Block[]): Promise<Result<void, Error>> {
    if (blocks.length === 0) return { ok: true, value: undefined };
    const result = await this.db.appendBlocks(blocks);
    if (!result.ok) {
      this.log.warn("appendBlocks failed (%s), retrying with insertBlocks", result.error);
      return this.db.insertBlocks(blocks);
    }
    return result;
  }
}
