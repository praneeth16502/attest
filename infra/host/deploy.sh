#!/bin/bash
# Runs an image tag: called by the Deploy workflow over SSM, or by hand.
#   /opt/attest/deploy.sh <tag>
set -euo pipefail
cd /opt/attest
source stack.env
tag="${1:-latest}"

/opt/attest/secrets.sh
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "${IMAGE_REPO%%/*}"
# Compose reads .env for ${...} in compose.yml; the app's secrets live apart in secrets.env.
{ cat stack.env; echo "IMAGE=$IMAGE_REPO:$tag"; } > .env

docker compose pull --quiet api
docker compose up -d --wait --remove-orphans

# A fresh instance has an empty database: build the demo now rather than at 04:00.
if [ "$(docker compose exec -T mongo mongosh attest --quiet --eval 'db.campaigns.countDocuments()')" = "0" ]; then
  docker compose run --rm jobs reset-demo
fi
docker image prune -f >/dev/null
echo "running $IMAGE_REPO:$tag"
