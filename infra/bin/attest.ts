import { App } from "aws-cdk-lib";
import { AttestStack } from "../lib/attest-stack.js";

const app = new App();
const ctx = (key: string) => app.node.tryGetContext(key) as string | undefined;

new AttestStack(app, "Attest", {
  // Deploys to the account and region of the AWS credentials in use.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
  instanceType: ctx("instanceType") ?? "t3.small",
  ...(ctx("githubRepo") ? { githubRepo: ctx("githubRepo") } : {}),
  ...(ctx("githubOidcProviderArn") ? { githubOidcProviderArn: ctx("githubOidcProviderArn") } : {}),
  ...(ctx("alertEmail") ? { alertEmail: ctx("alertEmail") } : {}),
  ...(ctx("monthlyBudgetUsd") ? { monthlyBudgetUsd: Number(ctx("monthlyBudgetUsd")) } : {}),
});
