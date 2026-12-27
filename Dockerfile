FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json tsconfig.buyer.json ./
COPY specs/fixtures.json ./specs/fixtures.json
COPY src ./src
COPY vendor ./vendor

RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV HOST=0.0.0.0

CMD ["node", "dist/server/server/start.js"]
