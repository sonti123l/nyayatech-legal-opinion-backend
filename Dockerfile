# Playwright's image ships Node plus the exact Chromium build that playwright@1.65.1 expects.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production \
    PORT=3001 \
    HEADLESS=true \
    EC_PDF_DIR=/app/storage/ec-pdfs

RUN mkdir -p /app/storage/ec-pdfs && chown -R pwuser:pwuser /app/storage
USER pwuser

EXPOSE 3001
CMD ["node", "dist/index.js"]
