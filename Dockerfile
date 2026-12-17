FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ ./src/
RUN mkdir -p /data/github-skills-mcp && chown node:node /data/github-skills-mcp && chmod 700 /data/github-skills-mcp
USER node
CMD ["node", "src/cli.mjs", "--hosted", "--config", "/config/skills.json", "--refresh-seconds", "3600"]
