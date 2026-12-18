FROM oven/bun:1.4.5
RUN apt-get update && apt-get install -y --no-install-recommends git && apt-get clean && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV DATA_DIR=/var/lib/stitch
RUN mkdir -p /var/lib/stitch && chown bun:bun /var/lib/stitch
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY --chown=bun:bun src ./src
USER bun
EXPOSE 3180
CMD ["bun","src/service.ts","serve"]
