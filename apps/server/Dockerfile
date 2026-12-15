FROM node:24-alpine
WORKDIR /app
COPY package.json ./
# monorepo: build context 係項目根目錄（見 README / docker-compose.yml）
COPY apps/server/package.json apps/server/package.json
COPY packages packages
COPY apps/server/src apps/server/src
COPY apps/server/tsconfig.json apps/server/tsconfig.json
RUN cd apps/server && npm install --omit=dev --ignore-scripts || true
RUN npm install -g typescript@6 || true
RUN cd apps/server && tsc -p tsconfig.json
ENV NODE_ENV=production PORT=8787 DB_FILE=/data/yinjian.db
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "apps/server/dist/apps/server/src/index.js"]
