FROM node:24.22.1-slim
WORKDIR /usr/src/yarn-project
COPY yarn-project/ ./
RUN corepack enable && yarn workspaces focus --production @aztec-relay/relayer && yarn cache clean --all
ENTRYPOINT ["node", "--no-warnings", "/usr/src/yarn-project/relayer/dest/main.js"]
