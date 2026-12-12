#!/bin/bash
# Reads the sign-in secrets from SSM Parameter Store into a root-only file for Compose.
set -euo pipefail
source /opt/attest/stack.env
get() { aws ssm get-parameter --region "$AWS_REGION" --with-decryption --name "$PARAM_PREFIX/$1" --query Parameter.Value --output text; }
umask 077
# Single quotes: Compose takes the value literally (the hash contains $).
{
  echo "ADMIN_PASSWORD_HASH='$(get admin-password-hash)'"
  echo "SESSION_SECRET='$(get session-secret)'"
} > /opt/attest/secrets.env
