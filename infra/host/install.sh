#!/bin/bash
# First boot (from user data): Docker, Compose, systemd units, then the first deploy.
set -euo pipefail
cd /opt/attest

# 1 GB of swap: the nightly demo reset seeds a company next to MongoDB on a 2 GB instance.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi

dnf install -y docker
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
  "https://github.com/docker/compose/releases/download/v2.32.4/docker-compose-linux-$(uname -m)"
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose /opt/attest/*.sh

cp systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl enable attest.service attest-risk.timer attest-reset-demo.timer
systemctl start attest-risk.timer attest-reset-demo.timer

# The image arrives with the first deploy. Until then there's nothing to run.
/opt/attest/deploy.sh latest || echo "No image in the repository yet: run the Deploy workflow."
