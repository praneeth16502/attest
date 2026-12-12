/**
 * Asks the model for recommendations on a campaign's pending attention items.
 *
 *   npm run recommend -- --campaign <id> [--limit 100] [--model claude-opus-5-5]
 *
 * Needs ANTHROPIC_API_KEY or an `ant auth login` profile.
 */
import { ObjectId } from "mongodb";
import { parseArgs } from "node:util";
import { enrichCampaign } from "../src/ai/enrich.js";
import { AnthropicLLM, DEFAULT_MODEL } from "../src/ai/llm.js";
import { loadConfig } from "../src/config.js";
import { connectMongo } from "../src/db/mongo.js";

const { values } = parseArgs({
  options: {
    campaign: { type: "string" },
    limit: { type: "string", default: "0" },
    model: { type: "string", default: DEFAULT_MODEL },
    concurrency: { type: "string", default: "8" },
  },
});
if (!values.campaign || !ObjectId.isValid(values.campaign)) {
  console.error("usage: npm run recommend -- --campaign <campaign id> [--limit n]");
  process.exit(2);
}

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
try {
  const result = await enrichCampaign(db, new ObjectId(values.campaign), new AnthropicLLM(values.model), {
    limit: Number(values.limit),
    concurrency: Number(values.concurrency),
    onError: (e) => console.warn("model call failed, used rules:", (e as Error).message),
  });
  console.log(result);
} finally {
  await client.close();
}
