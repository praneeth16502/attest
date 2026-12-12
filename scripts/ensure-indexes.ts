import { loadConfig } from "../src/config.js";
import { connectMongo } from "../src/db/mongo.js";
import { INDEXES, ensureIndexes } from "../src/db/indexes.js";

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
try {
  await ensureIndexes(db);
  console.log(`ensured ${INDEXES.length} indexes on ${config.MONGO_DB}`);
} finally {
  await client.close();
}
