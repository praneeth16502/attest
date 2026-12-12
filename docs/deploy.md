# Deploying the demo to AWS

The hosted demo: one instance behind CloudFront, deployed from GitHub Actions. Why it's shaped this way, what it costs and what would change for production: [ADR-004](adr/004-deployment.md).

```
browser ──HTTPS──▶ CloudFront ──HTTP──▶ EC2 (t3.small, port 80 from CloudFront only)
                                         ├─ api      Fastify + dashboard  ──OTLP──┐
                                         ├─ jobs     nightly risk run, demo reset ─┤
                                         ├─ mongo    data on the instance volume   │
                                         ├─ redis                                  ▼
                                         └─ otel     ADOT collector ──▶ X-Ray traces, CloudWatch metrics
GitHub Actions ──OIDC──▶ ECR push, then SSM Run Command: deploy.sh <sha>
```

## One-time setup

You need an AWS account, the AWS CLI signed in with rights to create IAM roles, and Node 22.

**1. Store the sign-in secrets.** CloudFormation can't create SecureString parameters, so they're made by hand. Generate the values (the password prompt is hidden):

```bash
npm run hash-password
```

Then store each printed value. The single quotes matter, because the hash contains `$`:

```bash
aws ssm put-parameter --type SecureString --name /attest/admin-password-hash --value '<ADMIN_PASSWORD_HASH>'
```

```bash
aws ssm put-parameter --type SecureString --name /attest/session-secret --value '<SESSION_SECRET>'
```

**2. Deploy the stack.** Bootstrapping is once per account and region. `githubRepo` creates the deploy role; `alertEmail` creates the monthly budget alert.

```bash
cd infra && npm ci && npx cdk bootstrap
```

```bash
npx cdk deploy -c githubRepo=<owner>/<repo> -c alertEmail=<you@example.com>
```

If the account already has a GitHub OIDC provider, also pass `-c githubOidcProviderArn=<arn>`. The outputs are the URL, the instance id, the image repository and the deploy role.

**3. Point GitHub at it.** In the repository's Settings → Secrets and variables → Actions → Variables, add:

| Variable | Value |
|---|---|
| `AWS_DEPLOY_ROLE_ARN` | `DeployRoleArn` output |
| `AWS_REGION` | the region you deployed to |
| `ATTEST_IMAGE_REPO` | `ImageRepo` output |
| `ATTEST_INSTANCE_ID` | `InstanceId` output |

**4. Deploy the app.** Run the **Deploy** workflow from the Actions tab. The first run builds the image, starts everything and seeds the demo, which takes about five minutes. Then open the `Url` output and sign in.

## Day to day

- **Ship a change:** merge to `main`, then run **Deploy**.
- **Logs:** CloudWatch Logs, group `/attest/containers`, one stream per container.
- **Traces:** X-Ray → Traces, service `attest-api`; jobs are `attest-jobs`.
- **Metrics:** CloudWatch → Metrics → `Attest`.
- **A shell on the host:** run `aws ssm start-session --target <InstanceId>`, then `cd /opt/attest && docker compose ps`.
- **Run a job now:**

  ```bash
  sudo systemctl start attest-reset-demo
  ```

  The jobs are `attest-risk` (nightly at 02:00 UTC) and `attest-reset-demo` (04:00 UTC).
- **Change the password:** put a new hash in `/attest/admin-password-hash` with `--overwrite`, then run `sudo systemctl restart attest` on the host.
- **Sign everyone out:** overwrite `/attest/session-secret` and restart.
- **Pause the bill:** stopping the instance leaves about $5 a month (volume and address).
- **Remove everything:** run `npx cdk destroy` in `infra/`, then delete the two SSM parameters.

## What CI checks, and what it can't

On every push, CI builds the image and runs it in production mode against a real MongoDB and Redis. It checks that:
- the API is closed until sign-in, and the dashboard is served;
- signing in works;
- the demo reset job seeds a campaign;
- the CDK stack synthesizes and the host scripts parse.

It can't prove the instance boots or that the collector reaches X-Ray: only a real deploy does.
