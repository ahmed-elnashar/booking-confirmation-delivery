#!/bin/sh
# Docker compose only. Runs the given command with the secrets from /secrets/env (written by
# make-secrets.sh). A value already set in the environment wins, so `OPS_TOKEN=abc docker compose up`
# uses abc.
set -eu
while IFS='=' read -r name value; do
  if [ -z "$(printenv "$name" || true)" ]; then
    export "$name=$value"
  fi
done < /secrets/env
exec "$@"
