import { ObjectId, type Db } from "mongodb";
import {
  C,
  type Connector as ConnectorDoc,
  type ResourceState,
  type SyncResource,
  type SyncRun,
  type SyncRunStatus,
} from "../db/collections.js";
import type { Connector, ListOptions, Page } from "../connectors/types.js";
import type { SyncPageJob } from "../queue/index.js";
import {
  sweepTombstones,
  writeEntitlements,
  writeGrants,
  writeNonHumanIdentities,
  writeUsers,
  type WriteContext,
  type WriteResult,
} from "./writer.js";

/**
 * Resources sync in phases because later ones reference earlier ones:
 * NHIs resolve their human owner through user accounts, and grants resolve
 * both accounts and entitlements. Resources within a phase run in parallel.
 */
export const PHASES: SyncResource[][] = [["users", "entitlements"], ["nonHumanIdentities"], ["grants"]];

const TERMINAL: ResourceState[] = ["succeeded", "failed"];

export interface LoadedConnector {
  doc: ConnectorDoc;
  connector: Connector;
}

export interface SyncPorts {
  db: Db;
  enqueue(job: SyncPageJob): Promise<void>;
  loadConnector(connectorId: ObjectId): Promise<LoadedConnector>;
  now?: () => Date;
}

/**
 * Orchestrates a sync run. Holds no state of its own: progress lives on the
 * `syncRuns` document and every transition is a conditional update, so any
 * number of workers can process pages, and a retried page is safe.
 */
export class SyncEngine {
  private readonly now: () => Date;

  constructor(private readonly ports: SyncPorts) {
    this.now = ports.now ?? (() => new Date());
  }

  private get runs() {
    return this.ports.db.collection<SyncRun>(C.syncRuns);
  }

  async startRun(connectorId: ObjectId, requested?: SyncRun["mode"]): Promise<ObjectId> {
    const { doc, connector } = await this.ports.loadConnector(connectorId);
    const watermark = doc.lastSuccessfulSyncStartedAt;
    const canIncremental = connector.capabilities.incremental && watermark !== undefined;
    const mode = requested === "incremental" && canIncremental ? "incremental" : "full";

    const resource = { state: "pending" as const, pages: 0 };
    const run: SyncRun = {
      _id: new ObjectId(),
      connectorId,
      appId: doc.appId,
      mode,
      ...(mode === "incremental" && watermark ? { updatedSince: watermark } : {}),
      status: "running",
      startedAt: this.now(),
      resources: { users: resource, entitlements: resource, nonHumanIdentities: resource, grants: resource },
      counts: { pagesDone: 0, pagesFailed: 0, written: 0, unchanged: 0, unresolved: 0 },
    };
    await this.runs.insertOne(run);
    await this.advance(run._id);
    return run._id;
  }

  /** Fetches one page, writes it, and enqueues the next page or finishes the resource. */
  async processPage(job: SyncPageJob): Promise<void> {
    const runId = new ObjectId(job.syncRunId);
    const run = await this.runs.findOne({ _id: runId }, { projection: { status: 1, appId: 1 } });
    if (!run || run.status !== "running") return; // run finished or was cancelled

    const { connector } = await this.ports.loadConnector(new ObjectId(job.connectorId));
    const opts: ListOptions = {
      ...(job.cursor !== undefined ? { cursor: job.cursor } : {}),
      ...(job.updatedSince !== undefined ? { updatedSince: new Date(job.updatedSince) } : {}),
    };
    const ctx: WriteContext = { db: this.ports.db, appId: run.appId, runId };

    const { page, result } = await this.fetchAndWrite(connector, job.resourceType, opts, ctx);

    await this.runs.updateOne(
      { _id: runId },
      {
        $inc: {
          [`resources.${job.resourceType}.pages`]: 1,
          "counts.pagesDone": 1,
          "counts.written": result.written,
          "counts.unchanged": result.unchanged,
          "counts.unresolved": result.unresolved,
        },
      },
    );

    if (page.nextCursor !== undefined) {
      await this.ports.enqueue({ ...job, cursor: page.nextCursor });
    } else {
      await this.resourceFinished(runId, job.resourceType, "succeeded");
    }
  }

  /** Called once a page job has used up its retries (the dead-letter path). */
  async pageFailed(job: SyncPageJob, error: string): Promise<void> {
    const runId = new ObjectId(job.syncRunId);
    await this.runs.updateOne({ _id: runId }, { $inc: { "counts.pagesFailed": 1 } });
    await this.resourceFinished(runId, job.resourceType, "failed", error);
  }

  private async fetchAndWrite(
    connector: Connector,
    resource: SyncResource,
    opts: ListOptions,
    ctx: WriteContext,
  ): Promise<{ page: Page<unknown>; result: WriteResult }> {
    switch (resource) {
      case "users": {
        const page = await connector.listUsers(opts);
        return { page, result: await writeUsers(ctx, page.items) };
      }
      case "nonHumanIdentities": {
        const page = await connector.listNonHumanIdentities(opts);
        return { page, result: await writeNonHumanIdentities(ctx, page.items) };
      }
      case "entitlements": {
        const page = await connector.listEntitlements(opts);
        return { page, result: await writeEntitlements(ctx, page.items) };
      }
      case "grants": {
        const page = await connector.listGrants(opts);
        return { page, result: await writeGrants(ctx, page.items) };
      }
    }
  }

  private async resourceFinished(
    runId: ObjectId,
    resource: SyncResource,
    state: "succeeded" | "failed",
    error?: string,
  ): Promise<void> {
    await this.runs.updateOne(
      { _id: runId, [`resources.${resource}.state`]: "running" },
      { $set: { [`resources.${resource}.state`]: state, ...(error ? { [`resources.${resource}.error`]: error } : {}) } },
    );
    await this.advance(runId);
  }

  /**
   * Starts the first phase that isn't finished, or finishes the run. Each
   * pending→running flip is conditional, so when two workers finish the last
   * resources of a phase at the same moment, only one enqueues the next phase.
   */
  private async advance(runId: ObjectId): Promise<void> {
    const run = await this.runs.findOne({ _id: runId });
    if (!run || run.status !== "running") return;

    for (const phase of PHASES) {
      if (phase.every((r) => TERMINAL.includes(run.resources[r].state))) continue;
      for (const r of phase) {
        if (run.resources[r].state !== "pending") continue;
        const flipped = await this.runs.updateOne(
          { _id: runId, [`resources.${r}.state`]: "pending" },
          { $set: { [`resources.${r}.state`]: "running" } },
        );
        if (flipped.modifiedCount === 1) {
          await this.ports.enqueue({
            syncRunId: runId.toHexString(),
            connectorId: run.connectorId.toHexString(),
            resourceType: r,
            ...(run.updatedSince ? { updatedSince: run.updatedSince.toISOString() } : {}),
          });
        }
      }
      return;
    }
    await this.finish(run);
  }

  private async finish(run: SyncRun): Promise<void> {
    const states = Object.values(run.resources).map((r) => r.state);
    const failed = states.filter((s) => s === "failed").length;
    const status: SyncRunStatus = failed === 0 ? "succeeded" : failed === states.length ? "failed" : "partial";
    const finishedAt = this.now();

    // Only a complete full sync knows what's gone. The sweep is idempotent, so
    // two workers racing to finish the same run is harmless.
    const tombstoned =
      status === "succeeded" && run.mode === "full"
        ? await sweepTombstones(this.ports.db, run.appId, run._id, finishedAt)
        : 0;

    const res = await this.runs.updateOne(
      { _id: run._id, status: "running" },
      { $set: { status, finishedAt, tombstoned } },
    );
    if (res.modifiedCount === 1 && status === "succeeded") {
      await this.ports.db.collection<ConnectorDoc>(C.connectors).updateOne(
        { _id: run.connectorId },
        {
          $set: {
            lastSuccessfulSyncStartedAt: run.startedAt,
            ...(run.mode === "full" ? { lastFullSyncAt: finishedAt } : {}),
          },
        },
      );
    }
  }
}
