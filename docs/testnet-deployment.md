# Testnet Deployment & Validation Report (2026-12-04)

Summary of the `aztec-relay` Sepolia / Aztec testnet deployment and live end-to-end validation performed on Friday, 2026-12-04.

## 1. Accounts

- **L1 Deployer (Sepolia):** [`0xafA7c39d881214C7EfA53bf1d8B9d2e2e537C72f`](https://sepolia.etherscan.io/address/0xafA7c39d881214C7EfA53bf1d8B9d2e2e537C72f)
- **L2 Deployer / Test App (Aztec):** `0x06f740591c0debef307752c5442a43e298170d468380515b756a789c1d8eb173`
- **GKE Relayer (Sepolia, mnemonic index `7998`):** [`0x317EE852033d3ba9457DadB60382bEe8F831b14A`](https://sepolia.etherscan.io/address/0x317EE852033d3ba9457DadB60382bEe8F831b14A) (funded with `0.01 sepETH` via [`0x51fb3d9e...326a9a`](https://sepolia.etherscan.io/tx/0x51fb3d9e0cc1bd51210e6a169c2e1382bd4898b552ad03437bfe625c0f326a9a))

## 2. Deployed Contracts

### L1 (Sepolia, Chain ID `11155111`)

| Contract | Address | Deployment Tx |
| --- | --- | --- |
| `RelayExecutor` | [`0x8f2a30Ab476bB8A51fa977fB9738029cC189eA91`](https://sepolia.etherscan.io/address/0x8f2a30Ab476bB8A51fa977fB9738029cC189eA91) | [`0x01bab551...609b60`](https://sepolia.etherscan.io/tx/0x01bab5513a1087fdf564788a0440f6f6aa64f5b851e11379d18610bba5609b60) |
| `ProofTimestamper` | [`0xc4b37Ba0800174A22F128E4b798183EBA115FBb3`](https://sepolia.etherscan.io/address/0xc4b37Ba0800174A22F128E4b798183EBA115FBb3) | [`0x04e6680d...c0bc08`](https://sepolia.etherscan.io/tx/0x04e6680da413eff8fefe0caac9056f7a1651c5c8393269208052f7d074c0bc08) |
| `RelayVault` | [`0x791BDc6Ea3459Ef41Ba431ee667441C4CbA1b942`](https://sepolia.etherscan.io/address/0x791BDc6Ea3459Ef41Ba431ee667441C4CbA1b942) | [`0xd27297e9...8c913`](https://sepolia.etherscan.io/tx/0xd27297e9faf6248771a1f2d696444728baca0f15548e33a6c3d7bbf1b7e8c913) |

### L2 (Aztec Testnet)

| Contract | Address | Class ID | Deployment Tx |
| --- | --- | --- | --- |
| `RelayLedger` | `0x18aca66bb33ee084ed2c272a67a4536554c5219f5bc2282b5d4fd7bb3d4b66a2` | `0x013a472dcaa1c0f47c60e43d00f64c3ee0f94ef16eb6a3f778c4f75dbdfc6bee` | `0x2d325e1a636b50ff7aabd907e868dc6e1aa75a5726acafdde59920d9855b85e7` |

### Verified Configuration

- **Rollup:** [`0x1f435a7F2dA358caF887A470FAeEE7d5D5f4eFBA`](https://sepolia.etherscan.io/address/0x1f435a7F2dA358caF887A470FAeEE7d5D5f4eFBA) (version `679261766`, node `6.1.0`, compatible with repo toolchain `6.0.0`)
- **`RelayVault.CLAIM_WINDOW`:** `86400` (24h)
- **`RelayVault` ↔ `RelayLedger` pairing:** verified `RelayVault.LEDGER() == 0x18aca66bb33ee084ed2c272a67a4536554c5219f5bc2282b5d4fd7bb3d4b66a2` and `RelayLedger.immutablesHash == 0x000000000000000000000000791bdc6ea3459ef41ba431ee667441c4cba1b942` (universal deploy, `salt = 0`, `deployer = 0`)

## 3. Relayer Deployment

- Built and pushed `alexghr/aztec-relayer:b401dd7` (`linux/amd64`, digest `sha256:9c99d231c5cb56468a791db1e8bd7f2b7229f8c712751abedafd122bf20bd17a`).
- Updated `helm/aztec-relayer/values-testnet.yaml` with the image tag and deployed `RelayLedger` / `RelayVault` addresses.
- Deployed Helm release `aztec-relayer` to `aztec-gke-public` in namespace `testnet-relayer` via `scripts/deploy-testnet.sh --set prover.adminUrl=""` (latency tips disabled for initial rollout).
- Verified `aztec-relayer-0` running (`1/1 Running`, `0` restarts) with persisted state at `/data/relayer-0x791bdc6ea3459ef41ba431ee667441c4cba1b942.json`.

## 4. End-to-End Validation

Every stage of the full relay lifecycle succeeded on live Sepolia / Aztec testnet:

1. **Test Target Deployed:** `MockSweeper` at [`0x8b7d6e10168c81e96af76de7e96aed4c9f574969`](https://sepolia.etherscan.io/address/0x8b7d6e10168c81e96af76de7e96aed4c9f574969) (tx [`0x636cec59...53578b`](https://sepolia.etherscan.io/tx/0x636cec59618d6c12feadb25b2eb3ae798a6eb2d407e8b76a20454e956553578b)).
2. **L1 Deposit (`400 FEE` → `RelayVault`):** [`0x87f4be87...12e560`](https://sepolia.etherscan.io/tx/0x87f4be87c642826e76d2c7677be2e445f181ae83abcb554fc5a4d67d2d12e560) (`messageIndex = 10880`).
3. **L2 Credit (`RelayLedger.credit`):** `0x08752840537f822c0e995e21c64395ab9ef0a7b744f36c3089ce8c5039d8be1f` — verified `RelayLedger.balance_of(app) == 400e18`.
4. **L2 Relay Request (`RelayLedger.request_relay_16_fields`):**
   - L2 Tx: `0x1667e09a7e98226ec1e4b66b3dde1d5848a00c51573e795e46436c8e6ab00e44` (L2 block `100143`, sent `18:13:08.8 UTC`)
   - Request ID: `0x00f4aff2ae2d8019b4941fa11ed80098b1970b67cdf728dd30de830986660ac2`
   - Sweep ID: `0x6fa6e8990e394cdbab617240c07d497d2b940aeba48d0c2258480337c99a1bbb`
   - Parameters: `gasLimit = 250_000`, `relayTip = 100 FEE`, `latencyTip = 0`
5. **Relayer L1 Execution (`RelayExecutor.executeBatch`):**
   - Discovered by `aztec-relayer-0` at `18:13:12.6 UTC` (**+3.8s** from L2 send)
   - Mined in Sepolia block `12271054` at `18:13:24.0 UTC` (**+15.2s** from L2 send): [`0x959b8e95...519a8f`](https://sepolia.etherscan.io/tx/0x959b8e9577bd5e3fd0793db543eec2975e027ebde14a2d95d1d59b9f10519a8f)
   - Verified `MockSweeper.swept(0x6fa6e899...) === true`
6. **Relayer L1 Payout Claim (`RelayVault.claim`):**
   - Automatically claimed once the epoch containing L2 block `100143` was proven on Sepolia
   - Mined in Sepolia block `12271209` at `18:50:00.0 UTC` (~36.5 min after execution): [`0x0c67088f...34cf27`](https://sepolia.etherscan.io/tx/0x0c67088f0bada0cda7fe6d26d21e729cf7b27b8043d7a85418f0bf4b2b34cf27)
   - Relayer received **`100.0050991014208 FEE`** (`100 FEE` tip + actual gas reimbursement)
   - App remainder credited in `RelayVault.remainders`: **`0.3498133985817 FEE`** (unused gas cap change)

## 5. Findings & Follow-Ups

- **Proposed vs. checkpointed tip ([A-2660](https://linear.app/aztec-labs/issue/A-2660/make-relayer-follow-checkpointed-chain)):** `Relayer.#sync()` currently scans up to `node.getChainTips().proposed`, which gave ~15s end-to-end latency but exposes the relayer to reorg risk if a proposed block is dropped before checkpointing. Follow-up scheduled for next cycle to follow `checkpointed` instead.
- **Simulation safety verified:** An earlier test request with `gasLimit = 100_000` (below Sepolia's ~127k gas cost for `MockSweeper.sweep`) was caught during pre-submission simulation (`CallFailed(0)`) without wasting L1 gas.
- **Not yet tested:** Latency tips (`ProofTimestamper` + prover node `proofSubmissionTargetAddress`), `RelayVault.refund`, and `RelayVault.pushRemainder`.
