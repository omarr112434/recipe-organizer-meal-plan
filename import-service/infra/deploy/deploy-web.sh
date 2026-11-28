#!/usr/bin/env bash
# Puts the pages of the login + Import & Ingredient service (Ahmed Bassem) on the team's S3 website
# (Amazon S3 static website hosting), next to the others, and puts CloudFront in front of it:
#   /             Omar's pages          DEPLOY-FLOCI.bat (infra/floci/deploy/deploy.js)
#   recipes/      Shakib's pages        DEPLOY-FLOCI.bat (infra/floci/deploy/recipes.js)
#   auth/, import/, ingredients/       THIS script: login, profile, admin, import pages
# It only ADDS these folders: it never deletes or changes the others' files, the bucket policy or
# its settings.
#
#   One bucket = one website, so one login works on every page and the links between pages
#   (/planner.html, /import/import.html, /recipes/recipes.html) keep working.
#
# CLOUDFRONT = THE WEBSITE ADDRESS (http://recipe-organizer.localhost:4566, as on real AWS):
#   /*                          -> the S3 bucket (the pages)
#   /api/auth/*, /api/admin/*,  -> our nginx -> load balancer -> the 3 copies of this service
#   /api/import*, /api/ingredients*
#   Pages and API share ONE address, so the login cookies (stay logged in, trusted device) work and
#   stay SameSite=Strict (no CSRF), and the API needs no CORS. A response headers policy adds the
#   security headers a bucket can't send (no framing = no clickjacking, no MIME sniffing, referrer).
#   Floci allows CloudFront to reach exactly one private host, "web" (docker-compose.yml).
#
# The plain S3 address still works too (pages call the API at API_ORIGIN = localhost:8080, which
# only accepts this website: CORS_ORIGINS), but there the cookies are not sent (another site), so a
# login lasts the 15 minutes of the access token. Use the CloudFront address.
#
# Run from Git Bash after START.bat and DEPLOY-FLOCI.bat (it makes the bucket; run this again after
# it, because it puts an empty stand-in at auth/js/auth-refresh.js):
#   bash import-service/infra/deploy/deploy-web.sh
# On real AWS: same script with your own credentials, without AWS_ENDPOINT_URL; the alias needs an
# ACM certificate + a Route 53 record, and the API origin is the load balancer's HTTPS address.
set -euo pipefail
export AWS_PAGER=""
cd "$(dirname "$0")/../../.."   # the project folder

export AWS_ENDPOINT_URL="${AWS_ENDPOINT_URL-http://localhost:4566}"   # Floci (empty = real AWS)
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-test}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-test}"
export AWS_DEFAULT_REGION="${AWS_REGION:-us-east-1}"
BUCKET="${WEB_BUCKET:-team07-meal-plan-web}"
API_ORIGIN="${API_ORIGIN:-http://localhost:8080}"     # used only from the plain S3 address
SITE_ALIAS="${SITE_ALIAS:-recipe-organizer.localhost}" # the CloudFront website address
API_ORIGIN_HOST="${API_ORIGIN_HOST:-web}"              # nginx, the front door of the service
API_ORIGIN_PORT="${API_ORIGIN_PORT:-8080}"
HEADERS_POLICY="team07-website-security-headers"
# http here (Floci on this PC has no certificate); on real AWS: redirect-to-https (every visitor on HTTPS)
VIEWER_PROTOCOL="${VIEWER_PROTOCOL:-allow-all}"

if ! aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  echo "The bucket $BUCKET does not exist yet: run DEPLOY-FLOCI.bat first (it makes the website bucket)."
  exit 1
fi

type_of() {
  case "$1" in
    *.html) echo 'text/html; charset=utf-8' ;;
    *.css)  echo 'text/css; charset=utf-8' ;;
    *.js)   echo 'text/javascript; charset=utf-8' ;;
    *.svg)  echo 'image/svg+xml' ;;
    *)      echo '' ;;
  esac
}

put() { # put <local file> <key in the bucket>
  aws s3api put-object --bucket "$BUCKET" --key "$2" --body "$1" \
    --content-type "$(type_of "$2")" --cache-control no-cache >/dev/null
  echo "  s3://$BUCKET/$2"
}

upload_folder() { # upload_folder <local folder> <folder in the bucket>
  local file
  while IFS= read -r file; do
    if [ -z "$(type_of "$file")" ]; then continue; fi   # only page files (html, css, js, svg)
    put "$1/$file" "$2/$file"
  done < <(cd "$1" && find . -type f | sed 's|^\./||' | sort)
}

echo "== Login, profile and admin pages (auth/)"
upload_folder import-service/auth/frontend auth
echo "== Import page (import/)"
upload_folder import-service/import/frontend import
echo "== Ingredients admin page (ingredients/)"
upload_folder import-service/ingredients/frontend ingredients

echo "== API address: same address on CloudFront, $API_ORIGIN on the plain S3 address"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# file:// path for the AWS CLI (a Windows path when it runs from Git Bash on Windows)
fileurl() { echo "file://$(cygpath -w "$1" 2>/dev/null || echo "$1")"; }
printf '%s\n' "// Made by import-service/infra/deploy/deploy-web.sh. Through CloudFront the API is on the SAME" \
  "// address as the page (''); on the plain S3 website address it is on its own address." \
  "window.API_ORIGIN = /\\.s3-website[.-]/.test(window.location.hostname) ? '$API_ORIGIN' : '';" > "$work/origin-line.js"
# api-origin.js = that line + the real file (which also draws the "Served by" badge)
cat "$work/origin-line.js" import-service/auth/frontend/js/api-origin.js > "$work/api-origin.js"
put "$work/api-origin.js" auth/js/api-origin.js
# auth-refresh.js is also loaded by Omar's and Shakib's pages, which don't load api-origin.js, so the
# bucket copy starts with the same line (replacing the empty stand-in Omar's deploy puts there).
cat "$work/origin-line.js" import-service/auth/frontend/js/auth-refresh.js > "$work/auth-refresh.js"
put "$work/auth-refresh.js" auth/js/auth-refresh.js

echo "== CloudFront: security headers policy"
policy_id="$(aws cloudfront list-response-headers-policies --type custom \
  --query "ResponseHeadersPolicyList.Items[?ResponseHeadersPolicy.ResponseHeadersPolicyConfig.Name=='$HEADERS_POLICY'].ResponseHeadersPolicy.Id | [0]" --output text)"
if [ -z "$policy_id" ] || [ "$policy_id" = "None" ]; then
  cat > "$work/headers.json" <<EOF
{
  "Name": "$HEADERS_POLICY",
  "Comment": "Security headers for the team website (a bucket cannot send headers)",
  "SecurityHeadersConfig": {
    "FrameOptions": { "FrameOption": "DENY", "Override": true },
    "ContentTypeOptions": { "Override": true },
    "ReferrerPolicy": { "ReferrerPolicy": "strict-origin-when-cross-origin", "Override": true }
  }
}
EOF
  policy_id="$(aws cloudfront create-response-headers-policy --response-headers-policy-config "$(fileurl "$work/headers.json")" \
    --query "ResponseHeadersPolicy.Id" --output text)"
fi
echo "  $HEADERS_POLICY: $policy_id"

echo "== CloudFront: distribution $SITE_ALIAS"
dist_id="$(aws cloudfront list-distributions \
  --query "DistributionList.Items[?Aliases.Items[0]=='$SITE_ALIAS'].Id | [0]" --output text)"
caller_ref="team07-website-$(date +%s)"
if [ -n "$dist_id" ] && [ "$dist_id" != "None" ]; then   # an update must keep its CallerReference
  caller_ref="$(aws cloudfront get-distribution-config --id "$dist_id" --query "DistributionConfig.CallerReference" --output text)"
fi
api_behavior() { # the API paths: every method, nothing cached, the login cookies and headers passed on
  cat <<EOF
      {
        "PathPattern": "$1", "TargetOriginId": "import-service", "ViewerProtocolPolicy": "$VIEWER_PROTOCOL",
        "AllowedMethods": { "Quantity": 7, "Items": ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
                            "CachedMethods": { "Quantity": 2, "Items": ["GET", "HEAD"] } },
        "ForwardedValues": { "QueryString": true, "Cookies": { "Forward": "all" }, "Headers": { "Quantity": 1, "Items": ["*"] } },
        "MinTTL": 0, "DefaultTTL": 0, "MaxTTL": 0, "Compress": false,
        "ResponseHeadersPolicyId": "$policy_id"
      }
EOF
}
cat > "$work/distribution.json" <<EOF
{
  "CallerReference": "$caller_ref",
  "Comment": "Team 07 website: pages from S3, login + import API to the load balancer",
  "Enabled": true,
  "DefaultRootObject": "index.html",
  "Aliases": { "Quantity": 1, "Items": ["$SITE_ALIAS"] },
  "Origins": { "Quantity": 2, "Items": [
    { "Id": "website-bucket", "DomainName": "$BUCKET.s3.amazonaws.com", "S3OriginConfig": { "OriginAccessIdentity": "" } },
    { "Id": "import-service", "DomainName": "$API_ORIGIN_HOST",
      "CustomOriginConfig": { "HTTPPort": $API_ORIGIN_PORT, "HTTPSPort": 443, "OriginProtocolPolicy": "http-only" } }
  ] },
  "DefaultCacheBehavior": {
    "TargetOriginId": "website-bucket", "ViewerProtocolPolicy": "$VIEWER_PROTOCOL",
    "AllowedMethods": { "Quantity": 2, "Items": ["GET", "HEAD"], "CachedMethods": { "Quantity": 2, "Items": ["GET", "HEAD"] } },
    "ForwardedValues": { "QueryString": true, "Cookies": { "Forward": "none" } },
    "MinTTL": 0, "DefaultTTL": 0, "MaxTTL": 0,
    "ResponseHeadersPolicyId": "$policy_id"
  },
  "CacheBehaviors": { "Quantity": 4, "Items": [
$(api_behavior '/api/auth/*'),
$(api_behavior '/api/admin/*'),
$(api_behavior '/api/import*'),
$(api_behavior '/api/ingredients*')
  ] }
}
EOF
if [ -n "$dist_id" ] && [ "$dist_id" != "None" ]; then
  etag="$(aws cloudfront get-distribution-config --id "$dist_id" --query ETag --output text)"
  aws cloudfront update-distribution --id "$dist_id" --if-match "$etag" \
    --distribution-config "$(fileurl "$work/distribution.json")" >/dev/null
  echo "  updated $dist_id"
else
  dist_id="$(aws cloudfront create-distribution --distribution-config "$(fileurl "$work/distribution.json")" \
    --query "Distribution.Id" --output text)"
  echo "  created $dist_id"
fi

echo
echo "Done. The website (CloudFront): http://$SITE_ALIAS:4566/auth/login.html"
echo "      same, CloudFront name:    http://$(echo "$dist_id" | tr 'A-Z' 'a-z').cloudfront.localhost:4566/"
echo "      plain S3 address:         http://$BUCKET.s3-website-$AWS_DEFAULT_REGION.localhost:4566/"
