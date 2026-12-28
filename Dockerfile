FROM node:22.18-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable && corepack prepare pnpm@10.8.1 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY src ./src
COPY docs ./docs
USER node
EXPOSE 4000
CMD ["node", "src/serve.ts"]
