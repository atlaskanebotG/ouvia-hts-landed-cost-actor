# Build stage: compile TypeScript
FROM apify/actor-node:24 AS builder
COPY --chown=myuser:myuser package*.json ./
RUN npm ci --include=dev --audit=false
COPY --chown=myuser:myuser tsconfig.json ./
COPY --chown=myuser:myuser src ./src
RUN npm run build

# Runtime stage: production dependencies + compiled JS only
FROM apify/actor-node:24
COPY --chown=myuser:myuser package*.json ./
RUN npm ci --omit=dev --audit=false \
    && rm -rf ~/.npm
COPY --from=builder --chown=myuser:myuser /usr/src/app/dist ./dist
COPY --chown=myuser:myuser .actor ./.actor
CMD ["node", "dist/main.js"]
