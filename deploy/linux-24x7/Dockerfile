FROM node:24-slim

ENV NODE_ENV=production \
    LUMINAGRID_API_HOST=0.0.0.0 \
    LUMINAGRID_API_PORT=8787 \
    LUMINAGRID_LOG_DIR=/var/lib/luminagrid/logs \
    LUMINAGRID_CALIBRATION_DIR=/var/lib/luminagrid/calibration

RUN apt-get update && apt-get install -y --no-install-recommends sqlite3 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r luminagrid && useradd -r -g luminagrid -m -d /var/lib/luminagrid luminagrid \
    && mkdir -p /app /var/lib/luminagrid/logs /var/lib/luminagrid/ledgers /var/lib/luminagrid/calibration \
    && chown -R luminagrid:luminagrid /app /var/lib/luminagrid

WORKDIR /app

COPY backend/package.json backend/package-lock.json ./backend/
RUN npm --prefix backend ci --omit=dev

COPY backend/ingestion-phase7/package.json backend/ingestion-phase7/package-lock.json ./backend/ingestion-phase7/
RUN npm --prefix backend/ingestion-phase7 ci --omit=dev

COPY js/report-exporter.js ./js/report-exporter.js
COPY database.rules.json ./database.rules.json
COPY backend/ ./backend/
COPY docs/deployment/phase58b/ ./docs/deployment/phase58b/
COPY docs/deployment/phase60/ ./docs/deployment/phase60/

RUN chown -R luminagrid:luminagrid /app
USER luminagrid

EXPOSE 8443 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "backend/api-server.js"]
