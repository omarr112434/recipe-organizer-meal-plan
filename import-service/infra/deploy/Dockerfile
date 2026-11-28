# One-shot container that deploys the Auth service to Floci with the AWS CLI.
# It builds the Lambda package on Linux (same as Lambda), so it works on every PC.
FROM node:24-alpine

RUN apk add --no-cache aws-cli zip bash

WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY auth/backend ./auth/backend
COPY auth/frontend ./auth/frontend
COPY ingredients/backend ./ingredients/backend
COPY ingredients/frontend ./ingredients/frontend
COPY import/backend ./import/backend
COPY import/frontend ./import/frontend
COPY infra ./infra

CMD ["bash", "infra/deploy/deploy.sh"]
