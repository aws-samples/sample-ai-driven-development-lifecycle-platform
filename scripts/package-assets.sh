#!/bin/bash
#
# Packages all deployment assets (agent source, UI build, Lambda zips, project
# context) and uploads them to a dedicated S3 bucket. Prints the bucket name
# on stdout so `yarn deploy-infrastructure` can pass it to the CDK.
#
# Bucket naming: aidlc-assets-<account>-<region>
# Override via the ASSETS_BUCKET_NAME env var if needed.
#

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &> /dev/null && pwd)

set -e

# ──────────────────────────────────────────────────────────────
# Resolve account + region
# ──────────────────────────────────────────────────────────────
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
AWS_REGION=${AWS_REGION:-${CDK_DEFAULT_REGION:-$(aws configure get region)}}

if [[ ! "$ACCOUNT_ID" =~ ^[0-9]{12}$ ]]; then
  echo "ERROR: could not resolve the AWS account ID (got '$ACCOUNT_ID')." >&2
  exit 1
fi

if [[ -z "$AWS_REGION" ]]; then
  echo "ERROR: no AWS region set. Run 'aws configure' or export AWS_REGION." >&2
  exit 1
fi

BUCKET_NAME=${ASSETS_BUCKET_NAME:-"aidlc-assets-${ACCOUNT_ID}-${AWS_REGION}"}

echo "Account:     $ACCOUNT_ID" >&2
echo "Region:      $AWS_REGION" >&2
echo "Bucket:      $BUCKET_NAME" >&2

# The bucket name is predictable, so another AWS account can create it first
# and grant us access through its bucket policy. A plain head-bucket would
# then succeed and we would upload the deployment code into a bucket we don't
# control. Every call that targets the bucket must therefore prove that this
# account owns it.
OWNER_ARGS=(--expected-bucket-owner "$ACCOUNT_ID")

# ──────────────────────────────────────────────────────────────
# Ensure the bucket exists (create it with sane defaults if not)
# ──────────────────────────────────────────────────────────────
if aws s3api head-bucket --bucket "$BUCKET_NAME" --region "$AWS_REGION" "${OWNER_ARGS[@]}" 2>/dev/null; then
  echo "Bucket $BUCKET_NAME already exists in account $ACCOUNT_ID — reusing." >&2
else
  echo "Creating bucket $BUCKET_NAME ..." >&2
  CREATE_ARGS=(--bucket "$BUCKET_NAME" --region "$AWS_REGION")
  if [[ "$AWS_REGION" != "us-east-1" ]]; then
    CREATE_ARGS+=(--create-bucket-configuration LocationConstraint="$AWS_REGION")
  fi
  # Fails with BucketAlreadyExists if another account holds the name.
  if ! aws s3api create-bucket "${CREATE_ARGS[@]}" >&2; then
    echo "ERROR: could not create bucket $BUCKET_NAME in account $ACCOUNT_ID." >&2
    echo "If another AWS account owns this name, set ASSETS_BUCKET_NAME to a different name." >&2
    exit 1
  fi

  aws s3api put-public-access-block \
    --bucket "$BUCKET_NAME" \
    "${OWNER_ARGS[@]}" \
    --public-access-block-configuration \
      "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true" >&2

  aws s3api put-bucket-encryption \
    --bucket "$BUCKET_NAME" \
    "${OWNER_ARGS[@]}" \
    --server-side-encryption-configuration \
      '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}' >&2
fi

# ──────────────────────────────────────────────────────────────
# Stage assets locally
# ──────────────────────────────────────────────────────────────
rm -f "$SCRIPT_DIR"/../*.zip

assets_dir="$SCRIPT_DIR"/../assets
mkdir -p "$assets_dir"
rm -fr "$assets_dir"/*

# Copy assetsSrc contents (project-context, isv-agents.json, etc.)
cp -r "$SCRIPT_DIR"/../assetsSrc/. "$assets_dir"/

# Build + zip UI, agent, and Lambda tool code
cd "$SCRIPT_DIR"
bash package-code.sh >&2

# ──────────────────────────────────────────────────────────────
# Upload to the assets bucket
# ──────────────────────────────────────────────────────────────
# `aws s3 sync` has no expected-bucket-owner option, and the build above can
# take minutes, so confirm ownership again immediately before uploading.
if ! aws s3api head-bucket --bucket "$BUCKET_NAME" --region "$AWS_REGION" "${OWNER_ARGS[@]}" 2>/dev/null; then
  echo "ERROR: bucket $BUCKET_NAME is not owned by account $ACCOUNT_ID. Refusing to upload." >&2
  exit 1
fi

echo "Uploading assets to s3://$BUCKET_NAME/assets/ ..." >&2
aws s3 sync "$assets_dir" "s3://$BUCKET_NAME/assets/" \
  --delete \
  --region "$AWS_REGION" >&2

# Emit the bucket name on stdout (last line) so callers can capture it
echo "$BUCKET_NAME"
