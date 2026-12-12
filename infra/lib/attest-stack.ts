import path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnCondition, CfnOutput, Duration, Fn, RemovalPolicy, Stack, Token, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import { Asset } from "aws-cdk-lib/aws-s3-assets";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";

export interface AttestStackProps extends StackProps {
  instanceType: string;
  /** "owner/name": lets that repository's GitHub Actions deploy, through OIDC (no stored keys). */
  githubRepo?: string;
  /** An account has one GitHub OIDC provider. Pass its ARN if it exists already; otherwise one is created. */
  githubOidcProviderArn?: string;
  /** Who gets the budget alerts. Without it, no budget is created. */
  alertEmail?: string;
  monthlyBudgetUsd?: number;
}

/** SecureString parameters, created by hand before the first deploy (CloudFormation can't create SecureStrings). */
export const PARAM_PREFIX = "/attest";

/**
 * The hosted demo, sized for cost rather than scale: one instance runs the API,
 * MongoDB, Redis and the OpenTelemetry collector under Docker Compose, behind
 * CloudFront for HTTPS. Why this shape, and what changes for production, is in
 * docs/deploy.md.
 */
export class AttestStack extends Stack {
  constructor(scope: Construct, id: string, props: AttestStackProps) {
    super(scope, id, props);

    const repo = new ecr.Repository(this, "Images", {
      repositoryName: "attest",
      imageScanOnPush: true,
      lifecycleRules: [{ maxImageCount: 10 }],
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: "/attest/containers",
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------- network
    // Public subnets only: no NAT gateway to pay for (a VPC itself is free). Its own VPC rather
    // than the default one, which some accounts have deleted.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const sg = new ec2.SecurityGroup(this, "Host", { vpc, description: "Attest host: HTTP from CloudFront only", allowAllOutbound: true });
    // Only CloudFront's origin-facing addresses may reach port 80. Looked up at deploy time: the list's id differs by region.
    const cloudfrontPrefixList = new cr.AwsCustomResource(this, "CloudFrontPrefixList", {
      onUpdate: {
        service: "EC2",
        action: "describeManagedPrefixLists",
        parameters: { Filters: [{ Name: "prefix-list-name", Values: ["com.amazonaws.global.cloudfront.origin-facing"] }] },
        physicalResourceId: cr.PhysicalResourceId.of("cloudfront-origin-facing"),
        outputPaths: ["PrefixLists.0.PrefixListId"],
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE }),
      installLatestAwsSdk: false,
    });
    sg.addIngressRule(ec2.Peer.prefixList(cloudfrontPrefixList.getResponseField("PrefixLists.0.PrefixListId")), ec2.Port.tcp(80), "CloudFront");

    // ---------------------------------------------------------------- host
    const role = new iam.Role(this, "HostRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      managedPolicies: [
        // Session Manager instead of SSH: no key pairs, no port 22.
        iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore"),
        // The collector's X-Ray traces and EMF metrics, and the containers' logs.
        iam.ManagedPolicy.fromAwsManagedPolicyName("AWSXrayWriteOnlyAccess"),
        iam.ManagedPolicy.fromAwsManagedPolicyName("CloudWatchAgentServerPolicy"),
      ],
    });
    repo.grantPull(role);
    logGroup.grantWrite(role);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter", "ssm:GetParameters"],
        resources: [this.formatArn({ service: "ssm", resource: "parameter", resourceName: `${PARAM_PREFIX.slice(1)}/*` })],
      }),
    );

    const hostFiles = new Asset(this, "HostFiles", { path: path.join(path.dirname(fileURLToPath(import.meta.url)), "../host") });
    hostFiles.grantRead(role);

    const userData = ec2.UserData.forLinux();
    const zip = userData.addS3DownloadCommand({ bucket: hostFiles.bucket, bucketKey: hostFiles.s3ObjectKey });
    userData.addCommands(
      "set -euo pipefail",
      "dnf install -y unzip",
      "mkdir -p /opt/attest",
      `unzip -o ${zip} -d /opt/attest`,
      [
        "cat > /opt/attest/stack.env <<EOF",
        `AWS_REGION=${this.region}`,
        `IMAGE_REPO=${repo.repositoryUri}`,
        `LOG_GROUP=${logGroup.logGroupName}`,
        `PARAM_PREFIX=${PARAM_PREFIX}`,
        "EOF",
      ].join("\n"),
      "bash /opt/attest/install.sh",
    );

    const instance = new ec2.Instance(this, "Instance", {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: new ec2.InstanceType(props.instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      role,
      userData,
      // Host files are part of the instance's definition: change them and the instance is rebuilt.
      // That's fine here, because the demo's data is rebuilt nightly anyway (docs/deploy.md).
      userDataCausesReplacement: true,
      requireImdsv2: true,
      blockDevices: [{ deviceName: "/dev/xvda", volume: ec2.BlockDeviceVolume.ebs(20, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
    });

    // A fixed address, so CloudFront's origin survives a stop/start.
    const eip = new ec2.CfnEIP(this, "Address", { domain: "vpc", instanceId: instance.instanceId });
    // CloudFront needs a host name, not an IP: the address's public DNS name (us-east-1 spells it differently).
    const dashed = Fn.join("-", Fn.split(".", eip.attrPublicIp));
    const hostIn = (suffix: string) => Fn.join("", ["ec2-", dashed, suffix]);
    let originHost: string;
    if (Token.isUnresolved(this.region)) {
      const isUsEast1 = new CfnCondition(this, "IsUsEast1", { expression: Fn.conditionEquals(this.region, "us-east-1") });
      originHost = Fn.conditionIf(isUsEast1.logicalId, hostIn(".compute-1.amazonaws.com"), hostIn(`.${this.region}.compute.amazonaws.com`)).toString();
    } else {
      originHost = hostIn(this.region === "us-east-1" ? ".compute-1.amazonaws.com" : `.${this.region}.compute.amazonaws.com`);
    }

    // ---------------------------------------------------------------- CloudFront
    const origin = new origins.HttpOrigin(originHost, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY, readTimeout: Duration.seconds(60) });
    const distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: "Attest demo",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        // The API and the app shell: never cached, cookies and query strings passed through.
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      additionalBehaviors: {
        // Vite's hashed bundles never change under the same name.
        "/assets/*": { origin, viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED },
      },
    });

    // ---------------------------------------------------------------- deploys from GitHub Actions
    if (props.githubRepo) {
      const provider = props.githubOidcProviderArn
        ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, "GitHubOidc", props.githubOidcProviderArn)
        : new iam.OpenIdConnectProvider(this, "GitHubOidc", { url: "https://token.actions.githubusercontent.com", clientIds: ["sts.amazonaws.com"] });
      const deployRole = new iam.Role(this, "DeployRole", {
        roleName: "attest-github-deploy",
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
          StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
          // Only workflows on main of this one repository.
          StringLike: { "token.actions.githubusercontent.com:sub": `repo:${props.githubRepo}:ref:refs/heads/main` },
        }),
      });
      repo.grantPullPush(deployRole);
      deployRole.addToPolicy(
        new iam.PolicyStatement({
          actions: ["ssm:SendCommand"],
          resources: [
            this.formatArn({ service: "ec2", resource: "instance", resourceName: instance.instanceId }),
            this.formatArn({ service: "ssm", account: "", resource: "document", resourceName: "AWS-RunShellScript" }),
          ],
        }),
      );
      deployRole.addToPolicy(new iam.PolicyStatement({ actions: ["ssm:GetCommandInvocation"], resources: ["*"] }));
      new CfnOutput(this, "DeployRoleArn", { value: deployRole.roleArn });
    }

    // ---------------------------------------------------------------- cost guard
    if (props.alertEmail) {
      const limit = props.monthlyBudgetUsd ?? 30;
      new budgets.CfnBudget(this, "Budget", {
        budget: { budgetName: "attest-monthly", budgetType: "COST", timeUnit: "MONTHLY", budgetLimit: { amount: limit, unit: "USD" } },
        notificationsWithSubscribers: [50, 90].map((threshold) => ({
          notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold, thresholdType: "PERCENTAGE" },
          subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail! }],
        })),
      });
    }

    new CfnOutput(this, "Url", { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, "InstanceId", { value: instance.instanceId });
    new CfnOutput(this, "ImageRepo", { value: repo.repositoryUri });
  }
}
