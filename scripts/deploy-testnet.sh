#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHART_DIR="${REPO_ROOT}/helm/aztec-relayer"
VALUES_FILE="${CHART_DIR}/values-testnet.yaml"

GCP_PROJECT_ID="${GCP_PROJECT_ID:-testnet-440309}"
GCP_REGION="${GCP_REGION:-us-west1-a}"
CLUSTER="${CLUSTER:-aztec-gke-public}"
NAMESPACE="${NAMESPACE:-testnet-relayer}"
RELEASE_NAME="${RELEASE_NAME:-aztec-relayer}"
L1_RPC_SECRET="${L1_RPC_SECRET:-sepolia-rpc-urls}"
MNEMONIC_SECRET="${MNEMONIC_SECRET:-sepolia-labs-testnet-mnemonic}"
RELAYER_MNEMONIC_INDEX="${RELAYER_MNEMONIC_INDEX:-7998}"

for cmd in gcloud helm jq aztec-cast; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "Missing required command: $cmd" >&2
    exit 1
  }
done

gcloud container clusters get-credentials "${CLUSTER}" \
  --region="${GCP_REGION}" \
  --project="${GCP_PROJECT_ID}"

KUBE_CONTEXT="gke_${GCP_PROJECT_ID}_${GCP_REGION}_${CLUSTER}"

if [[ -z "${L1_RPC_URL:-}" ]]; then
  L1_RPC_URL="$(gcloud secrets versions access latest --secret="${L1_RPC_SECRET}" --project="${GCP_PROJECT_ID}" | jq -er '.[0]')"
fi

if [[ -z "${RELAYER_PRIVATE_KEY:-}" ]]; then
  mnemonic="$(gcloud secrets versions access latest --secret="${MNEMONIC_SECRET}" --project="${GCP_PROJECT_ID}")"
  RELAYER_PRIVATE_KEY="$(aztec-cast wallet private-key --mnemonic "$mnemonic" --mnemonic-index "${RELAYER_MNEMONIC_INDEX}")"
  unset mnemonic
  relayer_address="$(aztec-cast wallet address --private-key "${RELAYER_PRIVATE_KEY}")"
  echo "Derived relayer address (index ${RELAYER_MNEMONIC_INDEX}): ${relayer_address}"
else
  relayer_address="$(aztec-cast wallet address --private-key "${RELAYER_PRIVATE_KEY}")"
  echo "Using relayer address: ${relayer_address}"
fi

secrets_file="$(umask 077 && mktemp)"
trap 'rm -f "$secrets_file"' EXIT

jq -n \
  --arg l1RpcUrl "${L1_RPC_URL}" \
  --arg privateKey "${RELAYER_PRIVATE_KEY}" \
  '{l1RpcUrl: $l1RpcUrl, privateKey: $privateKey}' > "$secrets_file"

helm upgrade --install "${RELEASE_NAME}" "${CHART_DIR}" \
  --kube-context "${KUBE_CONTEXT}" \
  --namespace "${NAMESPACE}" \
  --create-namespace \
  -f "${VALUES_FILE}" \
  -f "${secrets_file}" \
  "$@"
