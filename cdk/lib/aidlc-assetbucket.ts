import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

/**
 * Thin wrapper around an externally-managed S3 bucket that holds the zipped
 * deployment assets (agent source, UI build, Lambda code, project-context).
 *
 * The bucket is created and populated by `scripts/package-assets.sh` *before*
 * `cdk deploy` runs. The bucket name is passed in via CDK context
 * (`-c assetsBucketName=...`) and imported here with `fromBucketName`.
 *
 * Why not a CDK-managed bucket + BucketDeployment? A runtime BucketDeployment
 * custom resource requires a Lambda role with write access to the bucket,
 * which shares the same bucket policy that other consumers grant read from.
 * CloudFormation then can't break the ordering cycle. Uploading at package
 * time avoids that problem entirely — from CloudFormation's perspective, the
 * bucket already exists with the objects in place.
 *
 * Because the bucket is imported by name, nothing in CloudFormation proves
 * that this account owns it. Grant access through `grantRead` on this class
 * (not `bucket.grantRead`) so that every reader is also denied access when
 * the bucket belongs to another account.
 */
export class AssetsBucket extends Construct {
  public readonly bucket: s3.IBucket;
  public readonly keyPrefix: string;
  /** Account that must own the bucket: the account this stack deploys to. */
  public readonly ownerAccount: string;

  constructor(scope: Construct, id: string, bucketName: string) {
    super(scope, id);

    this.keyPrefix = "assets";
    this.ownerAccount = cdk.Stack.of(this).account;
    this.bucket = s3.Bucket.fromBucketName(this, "AssetBucket", bucketName);
  }

  /**
   * Returns the S3 key for a named asset placed under `./assets/`
   * by the packaging script.
   */
  public getS3Key(name: string): string {
    return `${this.keyPrefix}/${name}`;
  }

  /**
   * Grants `grantee` read access to the bucket, and adds an explicit Deny for
   * any S3 action on the bucket if another account owns it. The Deny also
   * overrides read access that comes from elsewhere, such as the grant that
   * `codebuild.Source.s3` adds on its own or a broad managed policy.
   */
  public grantRead(grantee: iam.IGrantable): iam.Grant {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ["s3:*"],
        resources: [this.bucket.bucketArn, this.bucket.arnForObjects("*")],
        conditions: {
          StringNotEquals: { "aws:ResourceAccount": this.ownerAccount },
        },
      }),
    );
    return this.bucket.grantRead(grantee);
  }
}
