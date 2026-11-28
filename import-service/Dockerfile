# One COPY of the Import & Ingredient service (login, ingredients, import): the container image that
# runs 3 times behind the load balancer (docker compose: import-api-1/2/3). On real AWS this is the
# image of the ECS task definition "recipe-import" (stored in ECR).
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

# production packages only (no test tools); the exact versions from the lock file
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# only the code the service runs: never .env, tests or local tools (see .dockerignore too)
COPY src ./src
COPY auth/backend ./auth/backend
COPY auth/frontend ./auth/frontend
COPY ingredients/backend ./ingredients/backend
COPY ingredients/frontend ./ingredients/frontend
COPY import/backend ./import/backend
COPY import/frontend ./import/frontend
COPY infra/scale/lb.js ./infra/scale/lb.js

# run as the unprivileged "node" user, not root: a bug in the app can't take over the container
USER node
EXPOSE 3001

# Docker checks the copy itself too (the load balancer also checks it every 3 s)
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/import-service/health >/dev/null || exit 1

CMD ["node", "src/server.js"]
