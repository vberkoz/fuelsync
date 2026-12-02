#!/usr/bin/env bash
set -euo pipefail

PROFILE="basil"
REGION="us-east-1"
STACK_NAME="fuelsync"
UPLOADS_BUCKET="fuelsync-uploads-653268860643"

HASH=$(shasum -a 256 backend/index.mjs | awk '{print substr($1,1,12)}')
ZIP_FILE="/tmp/fuelsync-backend-${HASH}.zip"
S3_KEY="_deploy/backend-${HASH}.zip"

echo "Packaging backend/index.mjs (${HASH})..."
rm -f "$ZIP_FILE"
zip -j -q "$ZIP_FILE" backend/index.mjs

if ! aws --profile "$PROFILE" --region "$REGION" s3api head-object --bucket "$UPLOADS_BUCKET" --key "$S3_KEY" >/dev/null 2>&1; then
  echo "Uploading $S3_KEY to s3://$UPLOADS_BUCKET..."
  aws --profile "$PROFILE" --region "$REGION" s3 cp "$ZIP_FILE" "s3://${UPLOADS_BUCKET}/${S3_KEY}" --quiet
fi

GOOGLE_CLIENT_ID=$(aws --profile "$PROFILE" --region "$REGION" ssm get-parameter --name /fuelsync/google-client-id --query "Parameter.Value" --output text)
GOOGLE_CLIENT_SECRET=$(aws --profile "$PROFILE" --region "$REGION" ssm get-parameter --name /fuelsync/google-client-secret --with-decryption --query "Parameter.Value" --output text)

echo "Deploying CloudFormation stack $STACK_NAME..."
aws --profile "$PROFILE" --region "$REGION" cloudformation deploy \
  --stack-name "$STACK_NAME" \
  --template-file cloudformation.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    LambdaCodeKey="$S3_KEY" \
    GoogleClientId="$GOOGLE_CLIENT_ID" \
    GoogleClientSecret="$GOOGLE_CLIENT_SECRET"

get_output() {
  aws --profile "$PROFILE" --region "$REGION" cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" \
    --output text
}

API_URL=$(get_output ApiUrl)
SITE_BUCKET=$(get_output SiteBucketName)
CF_DIST_ID=$(get_output CloudFrontDistributionId)
COGNITO_DOMAIN=$(get_output CognitoDomain)
CLIENT_ID=$(get_output UserPoolClientId)

echo "Writing web/app/config.js..."
cat > web/app/config.js <<EOF
window.FUELSYNC_CONFIG = {
  apiUrl: "${API_URL}",
  cognitoDomain: "${COGNITO_DOMAIN}",
  clientId: "${CLIENT_ID}",
  redirectUri: "https://fuelsync.vberkoz.com/app/auth/callback",
  logoutUri: "https://fuelsync.vberkoz.com/app/login"
};
EOF

echo "Syncing web/ to s3://$SITE_BUCKET..."
aws --profile "$PROFILE" --region "$REGION" s3 sync web/ "s3://${SITE_BUCKET}/" --delete --quiet

echo "Invalidating CloudFront distribution $CF_DIST_ID..."
aws --profile "$PROFILE" --region "$REGION" cloudfront create-invalidation \
  --distribution-id "$CF_DIST_ID" \
  --paths "/*" >/dev/null

echo "Deployment complete!"
echo "Landing: https://fuelsync.vberkoz.com/"
echo "Dashboard: https://fuelsync.vberkoz.com/app"
echo "API: $API_URL"
