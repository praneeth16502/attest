import { MongoClient, type Db } from "mongodb";

export async function connectMongo(url: string, dbName: string): Promise<{ client: MongoClient; db: Db }> {
  const client = new MongoClient(url, { appName: "attest" });
  await client.connect();
  return { client, db: client.db(dbName) };
}
