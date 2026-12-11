# Comprovante de Entrega — Veranum Indústria (produção, Railway).
# Node 24 + googleapis (Drive). O banco SQLite (app.db) e as fotos
# aguardando upload vivem em DATA_DIR — na Railway, monte um volume
# persistente nesse caminho (ex.: /data). Sem volume, o banco some a
# cada deploy.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY client ./client
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server/src/server.js"]
