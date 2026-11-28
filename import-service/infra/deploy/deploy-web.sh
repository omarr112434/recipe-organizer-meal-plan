#!/usr/bin/env bash
# Puts the pages of the login + Import & Ingredient service (Ahmed Bassem) on the team's S3 website
# (Amazon S3 static website hosting), next to the others:
#   /             Omar's pages          DEPLOY-FLOCI.bat (infra/floci/deploy/deploy.js)
#   recipes/      Shakib's pages        DEPLOY-FLOCI.bat (infra/floci/deploy/recipes.js)
#   auth/, import/, ingredients/       THIS script: login, profile, admin, import pages
# It only ADDS these folders: it never deletes or changes the others' files, the bucket policy or
# its settings.
#
#   One bucket = one website address, so one login works on every page and the links between pages
#   (/planner.html, /import/import.html, /recipes/recipes.html) keep working.
#
# Where each page's API is:
#   - Omar's and Shakib's pages: js/config.js (made by Omar's deploy) -> API Gateway + Lambda on Floci
#   - login / import / admin pages: auth/js/api-origin.js (made below) -> API_ORIGIN, the front door
#     of the service (nginx -> load balancer -> the 3 copies). Only that address may be called
#     (connect-src in each page's CSP), and the service only accepts this website (CORS_ORIGINS).
#
# Security of the bucket: public READ only (a website), set by Omar's deploy; writing needs AWS
# credentials. A bucket sends no security headers, so every page carries its own CSP <meta> copy.
# The refresh cookie stays SameSite=Strict (no CSRF): from the S3 address it is not sent, so a
# login there lasts the 15 minutes of the access token, then the user logs in again.
#
# Run from Git Bash after START.bat and DEPLOY-FLOCI.bat (it makes the bucket; run this again after
# it, because it puts an empty stand-in at auth/js/auth-refresh.js):
#   bash import-service/infra/deploy/deploy-web.sh
# On real AWS: same script with your own credentials, without AWS_ENDPOINT_URL, and API_ORIGIN set
# to the HTTPS address of the load balancer.
set -euo pipefail
export AWS_PAGER=""
cd "$(dirname "$0")/../../.."   # the project folder

export AWS_ENDPOINT_URL="${AWS_ENDPOINT_URL-http://localhost:4566}"   # Floci (empty = real AWS)
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-test}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-test}"
export AWS_DEFAULT_REGION="${AWS_REGION:-us-east-1}"
BUCKET="${WEB_BUCKET:-team07-meal-plan-web}"
API_ORIGIN="${API_ORIGIN:-http://localhost:8080}"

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

echo "== API address for the S3 website: $API_ORIGIN"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
printf '%s\n' "// Made by import-service/infra/deploy/deploy-web.sh: on the S3 website the pages call the API here." \
  "window.API_ORIGIN = '$API_ORIGIN';" > "$work/api-origin.js"
put "$work/api-origin.js" auth/js/api-origin.js
# auth-refresh.js is also loaded by Omar's and Shakib's pages, which don't load api-origin.js, so the
# S3 copy starts with the same line (replacing the empty stand-in Omar's deploy puts there).
cat "$work/api-origin.js" import-service/auth/frontend/js/auth-refresh.js > "$work/auth-refresh.js"
put "$work/auth-refresh.js" auth/js/auth-refresh.js

echo
echo "Done. The website: http://$BUCKET.s3-website-$AWS_DEFAULT_REGION.localhost:4566/auth/login.html"
