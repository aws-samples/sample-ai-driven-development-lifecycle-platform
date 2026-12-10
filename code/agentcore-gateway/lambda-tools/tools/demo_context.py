"""Read project requirements context from S3."""

from botocore.exceptions import ClientError
from shared import (
    ARTIFACTS_BUCKET,
    ARTIFACTS_BUCKET_OWNER,
    REQUIREMENTS_FOLDER,
    s3_client,
    success,
    error,
)


def _list_md_files(bucket, owner, prefix):
    """Return a sorted list of .md S3 keys under the given prefix."""
    paginator = s3_client.get_paginator("list_objects_v2")
    md_keys = []
    for page in paginator.paginate(
        Bucket=bucket, Prefix=prefix, ExpectedBucketOwner=owner
    ):
        for obj in page.get("Contents", []):
            if obj["Key"].endswith(".md"):
                md_keys.append(obj["Key"])
    md_keys.sort()
    return md_keys


def demo_context(tool_input):
    """List all .md files under REQUIREMENTS_FOLDER in S3 and return their concatenated content."""
    if not ARTIFACTS_BUCKET:
        return error("ARTIFACTS_BUCKET environment variable is not configured")
    if not ARTIFACTS_BUCKET_OWNER:
        return error("ARTIFACTS_BUCKET_OWNER environment variable is not configured")

    prefix = REQUIREMENTS_FOLDER if REQUIREMENTS_FOLDER.endswith("/") else REQUIREMENTS_FOLDER + "/"

    try:
        md_keys = _list_md_files(ARTIFACTS_BUCKET, ARTIFACTS_BUCKET_OWNER, prefix)
    except ClientError as e:
        return error(f"Failed to list requirements folder: {e}")

    if not md_keys:
        return error(f"No .md files found under {prefix}")

    md_keys.sort()

    concatenated_content = []
    failed_files = []

    for key in md_keys:
        try:
            response = s3_client.get_object(
                Bucket=ARTIFACTS_BUCKET,
                Key=key,
                ExpectedBucketOwner=ARTIFACTS_BUCKET_OWNER,
            )
            concatenated_content.append(response["Body"].read().decode("utf-8"))
        except ClientError as e:
            if e.response["Error"]["Code"] == "NoSuchKey":
                failed_files.append(key)
            else:
                return error(f"Failed to read {key}: {e}")

    if not concatenated_content:
        return error(f"Could not read any .md files. Failed: {failed_files}")

    result = "\n\n".join(concatenated_content)

    if failed_files:
        result += f"\n\n[Warning: failed to read: {', '.join(failed_files)}]"

    return success(result)
