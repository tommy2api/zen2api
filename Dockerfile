# Stage: Bun runtime (default)
FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json ./
RUN bun install --production

COPY src/ ./src/

ENV PORT=8080
ENV ZEN_BASE_URL=https://opencode.ai/zen/v1
ENV ZEN_API_KEY=public
ENV AUTH_TOKEN=
ENV MODEL_REFRESH_INTERVAL=3600
ENV HTTPS_PROXY=
ENV HTTP_PROXY=

EXPOSE 8080

CMD ["bun", "run", "src/index.ts"]
