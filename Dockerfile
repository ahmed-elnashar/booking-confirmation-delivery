FROM node:22-alpine

WORKDIR /app

# Install first, in its own layer, so a source change does not reinstall every package.
# Dev dependencies are kept on purpose: the processes run through tsx.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

EXPOSE 3000 4000

# The server by default. The guest-sim service overrides this with `npm run start:guest`.
CMD ["npm", "start"]
