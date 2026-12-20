#!/bin/sh
# Docker compose only. Writes random secrets to /secrets/env on the first start and keeps them after
# that, so a restart does not break acks that are still on their way. Runs as the node user, and
# umask 077 makes the file readable by that user only (mode 600).
set -eu
umask 077
if [ ! -s /secrets/env ]; then
  for name in WEBHOOK_SECRET ACK_SECRET OPS_TOKEN; do
    echo "$name=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  done > /secrets/env.tmp
  mv /secrets/env.tmp /secrets/env
  echo "secrets: wrote new random secrets to /secrets/env"
else
  echo "secrets: keeping the secrets in /secrets/env"
fi
