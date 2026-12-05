FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci --no-audit --no-fund
COPY src ./src
COPY web ./web
RUN npm --prefix web run build \
    && install -m 0755 node_modules/bun/bin/bun.exe /usr/local/bin/bun \
    && npm prune --omit=dev --no-audit --no-fund

FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY server/requirements.txt ./server/requirements.txt
RUN pip install --no-cache-dir -r server/requirements.txt 'psycopg[binary]>=3.2,<4' \
    && useradd --create-home --uid 10001 research \
    && install -d -o research -g research /app/.research
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web/dist ./web/dist
COPY package.json LICENSE ./
COPY licenses ./licenses
COPY src ./src
COPY scripts ./scripts
COPY specs ./specs
COPY market_research ./market_research
COPY server ./server
COPY deploy/entrypoint.sh /usr/local/bin/research-entrypoint
USER research
# Exercise the same non-root Bun runtime and offline research entry points used by the worker.
RUN bun --version \
    && bun --no-env-file scripts/research-settings.ts > /dev/null \
    && bun --no-env-file scripts/tushare.ts --list > /dev/null \
    && echo '{"symbol":"600519.SH","date":"2026-11-20","question":"Daily summary","mode":"offline"}' \
       | bun --no-env-file src/web/worker.ts > /tmp/offline-frames.jsonl \
    && python -c "import json; frames = open('/tmp/offline-frames.jsonl', encoding='utf-8'); assert any(json.loads(line).get('report', {}).get('sources') for line in frames)" \
    && rm /tmp/offline-frames.jsonl
EXPOSE 8000
ENTRYPOINT ["/bin/sh", "/usr/local/bin/research-entrypoint"]
CMD ["python", "-m", "uvicorn", "server.api:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
