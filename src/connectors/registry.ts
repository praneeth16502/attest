import type { Db, ObjectId } from "mongodb";
import { C, type Connector as ConnectorDoc } from "../db/collections.js";
import type { LoadedConnector } from "../sync/engine.js";
import { GitHubConnector } from "./github.js";
import type { Connector } from "./types.js";

/** Builds a connector from its stored settings; secrets come from the environment, never Mongo. */
export function createConnector(doc: ConnectorDoc, env: NodeJS.ProcessEnv = process.env): Connector {
  switch (doc.type) {
    case "github": {
      const token = env.GITHUB_TOKEN;
      const org = doc.config.org;
      if (!token) throw new Error("GITHUB_TOKEN is not set");
      if (!org) throw new Error(`connector ${doc._id.toHexString()} has no config.org`);
      return new GitHubConnector({ org, token });
    }
    default:
      throw new Error(`connector type ${doc.type} is not implemented yet`);
  }
}

/**
 * Loads connector documents and keeps one instance per connector, so per-instance
 * state (rate-limit bucket, outer-page cache) is shared by all its jobs in this process.
 */
export class ConnectorRegistry {
  private readonly cache = new Map<string, Promise<LoadedConnector>>();

  constructor(
    private readonly db: Db,
    private readonly factory: (doc: ConnectorDoc) => Connector = (doc) => createConnector(doc),
  ) {}

  load(connectorId: ObjectId): Promise<LoadedConnector> {
    const key = connectorId.toHexString();
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.db
        .collection<ConnectorDoc>(C.connectors)
        .findOne({ _id: connectorId })
        .then((doc) => {
          if (!doc) throw new Error(`connector ${key} not found`);
          return { doc, connector: this.factory(doc) };
        });
      hit.catch(() => this.cache.delete(key));
      this.cache.set(key, hit);
    }
    return hit;
  }
}
