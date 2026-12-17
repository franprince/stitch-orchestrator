FROM oven/bun:1.4.5
WORKDIR /app
ENV DATA_DIR=/var/lib/stitch
RUN mkdir -p /var/lib/stitch && chown bun:bun /var/lib/stitch
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src ./src
USER bun
CMD ["bun","src/service.ts","serve"]
