FROM node:22-alpine

WORKDIR /app

# The processes run as the non-root `node` user. It owns /app (npm ci writes node_modules there),
# /app/data (the file store) and /secrets (the generated secrets). A named volume mounted on an empty
# folder takes that folder's owner, so the volumes are writable by `node` too.
RUN mkdir -p /app/data /secrets && chown node:node /app /app/data /secrets

# Install first, in its own layer, so a source change does not reinstall every package.
# Dev dependencies are kept on purpose: the processes run through tsx. Optional ones too: `pg`, for
# STORE=pg.
COPY package.json package-lock.json ./
USER node
RUN npm ci

# The source stays owned by root, so the process cannot change its own code.
COPY . .

EXPOSE 3000 4000

# The server by default. The guest-sim service overrides this with `npm run start:guest`.
# Without WEBHOOK_SECRET, ACK_SECRET and OPS_TOKEN it refuses to start; docker-compose.yml makes them.
CMD ["npm", "start"]
