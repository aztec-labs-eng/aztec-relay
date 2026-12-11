# aztec-relay

Apps on Aztec L2 pay relayers to run calls on L1, and the relayers get AZTEC on L1. Thus a user does not pay L1 gas from an address that identifies them, for example for an exit or a deposit sweep.

## How it works

See [SPEC.md](SPEC.md). Relay v2, which settles requests in batches by epoch, is in [docs/v2/RELAY_V2.md](docs/v2/RELAY_V2.md). To run a relayer, see [yarn-project/relayer/README.md](yarn-project/relayer/README.md).

## Development

Install the Aztec toolchain pinned in `aztec-toolchain.sh` with `aztec-up install 6.0.0 && aztec-up use 6.0.0`. You also need Node 24 with corepack, and GNU parallel.

```sh
./bootstrap.sh          # install, build noir → l1 → yarn
./bootstrap.sh test     # noir, forge and jest tests
./bootstrap.sh format --check
./bootstrap.sh lint
```

[AGENTS.md](./AGENTS.md) lists the narrower commands for each layer.

## Design

[Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh) (draft, November 2026).
