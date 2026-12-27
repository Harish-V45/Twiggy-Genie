FROM node:22-slim

WORKDIR /app

# Install production dependencies only
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source, static UI, and seed dataset
COPY src ./src
COPY public ./public
COPY data ./data
COPY evals ./evals

ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/app/twiggy.db
ENV ORDER_SIM_ENABLED=true
ENV ORDER_SIM_INTERVAL_MS=15000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
