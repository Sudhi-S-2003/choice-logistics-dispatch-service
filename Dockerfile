FROM node:26-alpine AS builder

RUN apk add --no-cache openssl

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci

COPY . .

RUN npx prisma generate
RUN npm run build

FROM node:26-alpine AS runner

RUN apk add --no-cache openssl

WORKDIR /app

ENV NODE_ENV=production
# Every container runs in UTC (P9): the code never reads the machine's zone, and the business zone is BUSINESS_TIME_ZONE
ENV TZ=UTC
ENV PORT=4005

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/scripts ./scripts
# prisma/seed.ts runs on ts-node and imports from src
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./

# Not root. storage/ is the one place a service writes, and a mounted volume replaces it
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}

EXPOSE 4005

CMD ["node", "dist/main.js"]
