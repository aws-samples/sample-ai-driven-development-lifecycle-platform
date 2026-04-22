#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { AIDLCPlatformStack } from "../lib/aidlc-platform";

const app = new cdk.App();

const ideUrl = app.node.tryGetContext("ideUrl") || undefined;
const assetsBucketName = app.node.tryGetContext("assetsBucketName");

if (!assetsBucketName) {
  throw new Error(
    "Missing CDK context 'assetsBucketName'. Run via 'yarn deploy-infrastructure' " +
      "or pass '-c assetsBucketName=<bucket>' after running scripts/package-assets.sh.",
  );
}

const stack = new AIDLCPlatformStack(app, "AIDLCPlatformWorkshop", {
  ideUrl: ideUrl,
  assetsBucketName: assetsBucketName,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
