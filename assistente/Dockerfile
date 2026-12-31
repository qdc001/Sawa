# Assistente do dono (Claude Code + ligacao ao Klaru). Nao abre nenhuma porta.
FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data HOME=/data/home TZ=Africa/Maputo
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini && rm -rf /var/lib/apt/lists/*
# Versao fixa: o formato das sessoes guardadas pode mudar entre versoes.
RUN npm install -g @anthropic-ai/claude-code@2.1.358 && claude --version
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Montar um volume em /data: estado, sessao, correccoes e privado/ (historico).
RUN mkdir -p /data/home && chown -R node:node /data
USER node
VOLUME /data
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.js"]
