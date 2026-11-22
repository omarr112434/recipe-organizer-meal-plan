# The Meal Plan API (Node.js + Express), with the Recipe Library mounted in it.
# Built from the PROJECT folder (docker-compose: context ../.., dockerfile backend/Dockerfile),
# because the Recipe Library lives next to backend/ in recipe-library/. Only those two folders are
# sent to Docker (see Dockerfile.dockerignore next to this file).
FROM node:24-alpine

WORKDIR /app/backend
ENV NODE_ENV=production

# install only what the app needs to run (no test tools); the Recipe Library uses these too
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY backend ./
COPY recipe-library /app/recipe-library

# don't run as root inside the container
USER node
EXPOSE 3000
CMD ["node", "server.js"]
