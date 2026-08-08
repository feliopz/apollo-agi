FROM node:20-alpine

WORKDIR /app

# docker-cli: usado pelo comando /reset (redeploy/restart de emergência via socket).
# git: usado pelo módulo vault.js para Git sync do vault Obsidian.
RUN apk add --no-cache docker-cli git poppler-utils

# Instala dependências primeiro (cache de camada)
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# Código
COPY src ./src
COPY scripts ./scripts

# Config do agente: prompts modulares, registry de tools e mapeamento de skills.
# (prompt.js compõe o system prompt a partir destes diretórios.)
COPY prompts ./prompts
COPY tools ./tools
COPY skills ./skills

# Dados persistentes (sessões, modelo escolhido)
RUN mkdir -p /app/data
VOLUME ["/app/data"]

ENV NODE_ENV=production
EXPOSE 8787

CMD ["node", "src/server.js"]
