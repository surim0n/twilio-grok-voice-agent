FROM node:20-bookworm-slim
LABEL org.opencontainers.image.source=https://github.com/surim0n/twilio-grok-voice-agent

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
RUN mkdir -p /data/calls && chown -R node:node /data
VOLUME /data

ENV NODE_ENV=production
EXPOSE 3000

USER node
CMD ["node", "src/server.js"]
