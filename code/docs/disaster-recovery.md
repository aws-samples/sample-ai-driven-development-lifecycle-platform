# Disaster Recovery and Backup Procedures

This document describes what data exists, where it lives, how to back it up, and how to recover from common failure scenarios.

## Data Inventory

| Data | Storage | Durability | Backup Status |
|------|---------|------------|---------------|
| SDLC artifacts (markdown, code) | S3 files bucket | 11 nines (S3 standard) | No versioning, no cross-region replication |
| Session state (`aidlc-state.md`) | S3 files bucket | 11 nines | Overwritten on every stage transition |
| System prompt | S3 files bucket | 11 nines | Single file, no versioning |
| SPA static assets | S3 files bucket (`/web` prefix) | 11 nines | Regenerated on every deploy |
| Cognito users | Cognito User Pool | AWS-managed | No export configured |
| Cognito client secret | Secrets Manager | AWS-managed | No rotation configured |
| SSM parameters | SSM Parameter Store | AWS-managed | Regenerated on deploy |
| CloudWatch logs | CloudWatch Logs | 30-day retention | No export configured |
| Bedrock invocation logs | S3 + CloudWatch | S3: 11 nines, CW: 30 days | S3 bucket has RETAIN policy |
| Project metadata (names, descriptions) | Browser localStorage | None (client-side only) | No backup |

## S3 Data Protection

### Current State

The files bucket (`agentcore-files-{account}-{region}`) has:
- Block all public access: enabled
- Versioning: not enabled
- Cross-region replication: not configured
- Lifecycle rules: none
- Removal policy: `RETAIN` (prod/default) or `DESTROY` (dev)

### Enabling Versioning (Recommended)

Add versioning to the S3 bucket in `cdk/stack.ts`:

```typescript
this.filesBucket = new s3.Bucket(this, "FilesBucket", {
  // ... existing config ...
  versioned: true,  // Add this
});
```

With versioning enabled, overwritten or deleted objects can be recovered from previous versions.

### Enabling Cross-Region Replication

For critical production data, add replication to a bucket in another region:

```typescript
const replicaBucket = new s3.Bucket(this, "ReplicaBucket", {
  bucketName: `${config.s3.bucketNamePrefix}-replica-${this.account}-us-east-1`,
  // ... configure in target region
});

// Add replication rule (requires versioning on both buckets)
```

### Manual Backup

Back up all project data to a local directory:

```bash
BUCKET=$(aws cloudformation describe-stacks --stack-name AgentCoreStrandsStack \
  --query "Stacks[0].Outputs[?OutputKey=='S3BucketName'].OutputValue" --output text)

aws s3 sync "s3://$BUCKET" ./backup/ --exclude "web/*"
```

Restore from backup:

```bash
aws s3 sync ./backup/ "s3://$BUCKET"
```

### Backing Up a Specific Project

```bash
PROJECT_ID="my-project"
aws s3 sync "s3://$BUCKET/$PROJECT_ID/" "./backup/$PROJECT_ID/"
```

## Cognito User Recovery

### Export Users

Cognito does not support direct user export with passwords. To preserve user accounts:

```bash
# List all users
aws cognito-idp list-users \
  --user-pool-id $(aws ssm get-parameter --name /agentcore/cognito/user-pool-id --query Parameter.Value --output text) \
  --output json > cognito-users-backup.json
```

This exports usernames, emails, and attributes but not passwords. Users would need to reset passwords after restoration.

### Recreate Users (After Stack Rebuild)

After redeploying the stack with a new User Pool:

```bash
USER_POOL_ID=$(aws ssm get-parameter --name /agentcore/cognito/user-pool-id --query Parameter.Value --output text)

# Create user (they will need to set a new password)
aws cognito-idp admin-create-user \
  --user-pool-id $USER_POOL_ID \
  --username user@example.com \
  --user-attributes Name=email,Value=user@example.com
```

## Stack Recreation

The CDK stack is declarative — running `cdk deploy` recreates all infrastructure. However, stateful resources need care:

### Full Stack Rebuild Procedure

1. Back up S3 data:
   ```bash
   aws s3 sync "s3://$BUCKET" ./backup/ --exclude "web/*"
   ```

2. Export Cognito users (see above)

3. Note current SSM parameter values:
   ```bash
   bash scripts/get-params.sh > params-backup.txt
   ```

4. Destroy the old stack:
   ```bash
   bash scripts/destroy.sh --empty-bucket
   ```

5. Deploy the new stack:
   ```bash
   bash scripts/deploy.sh
   ```

6. Restore S3 data:
   ```bash
   NEW_BUCKET=$(aws cloudformation describe-stacks --stack-name AgentCoreStrandsStack \
     --query "Stacks[0].Outputs[?OutputKey=='S3BucketName'].OutputValue" --output text)
   aws s3 sync ./backup/ "s3://$NEW_BUCKET"
   ```

7. Recreate Cognito users (see above)

8. Update frontend `.env` with new values from `bash scripts/get-params.sh`

### Partial Recovery (Single Resource)

If a single resource is corrupted (e.g., Lambda function, Gateway target), CDK can update it in place:

```bash
bash scripts/deploy.sh
```

CDK detects drift and updates only changed resources.

## Environment Migration

### Migrating Project Data Between Environments

Copy a project's S3 data from one environment to another:

```bash
SOURCE_BUCKET="agentcore-files-123456789012-us-west-2"
TARGET_BUCKET="agentcore-files-123456789012-us-east-1"
PROJECT_ID="my-project"

aws s3 sync "s3://$SOURCE_BUCKET/$PROJECT_ID/" "s3://$TARGET_BUCKET/$PROJECT_ID/"
```

Note: The session state file (`aidlc-state.md`) contains no environment-specific references, so it is portable between environments.

### Migrating Between AWS Accounts

1. Back up all data from the source account
2. Deploy the stack in the target account (`bash scripts/deploy.sh`)
3. Copy S3 data to the new bucket
4. Recreate Cognito users in the new User Pool

## Common Failure Scenarios

### Accidental S3 Object Deletion

Without versioning (current default):
- Deleted objects are permanently lost
- Recovery requires restoring from a manual backup

With versioning enabled:
```bash
# List deleted objects
aws s3api list-object-versions --bucket $BUCKET --prefix "$PROJECT_ID/" \
  --query "DeleteMarkers[].{Key:Key,VersionId:VersionId}"

# Restore a deleted object by removing the delete marker
aws s3api delete-object --bucket $BUCKET --key "path/to/file.md" --version-id "DELETE_MARKER_VERSION_ID"
```

### Accidental Stack Deletion

If the stack is deleted with `RETAIN` removal policy (default for prod):
- S3 bucket and its contents survive
- Cognito User Pool is deleted (users lost)
- SSM parameters are deleted (regenerated on redeploy)
- Secrets Manager secret is deleted

Recovery:
1. Redeploy the stack: `bash scripts/deploy.sh`
2. The S3 bucket name will conflict — either import the existing bucket or change the prefix
3. Recreate Cognito users

If the stack is deleted with `DESTROY` removal policy (dev):
- S3 bucket and all contents are deleted
- All resources are deleted
- Recovery requires restoring from backup

### Corrupted Session State

If `aidlc-state.md` is corrupted or unparseable:
- The system falls back to a fresh SharedState with a warning logged
- The user is prompted to start fresh or resume (resume will start from the beginning)
- Previous artifacts in S3 are not deleted — only the state tracking is lost

To manually fix a corrupted state file:
```bash
# Download the state file
aws s3 cp "s3://$BUCKET/$PROJECT_ID/aidlc-docs/aidlc-state.md" ./state-backup.md

# Edit the file to fix corruption
# The format is documented in docs/shared-state-schema.md

# Upload the fixed file
aws s3 cp ./state-backup.md "s3://$BUCKET/$PROJECT_ID/aidlc-docs/aidlc-state.md"
```

### CloudFront Serving Stale Content

If the SPA shows outdated content after a deploy:

```bash
# Get the distribution ID
DIST_ID=$(aws cloudfront list-distributions \
  --query "DistributionList.Items[?Origins.Items[0].DomainName=='$BUCKET.s3.amazonaws.com'].Id" \
  --output text)

# Invalidate the cache
aws cloudfront create-invalidation --distribution-id $DIST_ID --paths "/*"
```

The CDK `BucketDeployment` construct automatically invalidates `/*` on deploy, but manual invalidation may be needed if the deploy partially failed.

### Bedrock Model Access Revoked

If Bedrock model access is revoked or the model ID changes:
1. Re-enable model access in the Bedrock console
2. Or update `runtime.bedrockModelId` in `cdk/config.ts` and redeploy

The agent will fail with `AccessDeniedException` until model access is restored.

## Monitoring Recovery Health

After any recovery procedure, verify system health:

```bash
# Check stack status
aws cloudformation describe-stacks --stack-name AgentCoreStrandsStack \
  --query "Stacks[0].StackStatus"

# Verify all SSM parameters exist
bash scripts/get-params.sh

# Test agent connectivity
bash scripts/test-invoke.sh --message "Hello, are you working?"

# Check CloudWatch for errors
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" \
  --start-time $(date -v-10M +%s000) \
  --filter-pattern "ERROR"
```
