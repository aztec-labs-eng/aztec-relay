# Request encoding

The `RelayLedger` hashes each request into an L2-to-L1 message. The `RelayVault` and the `RelayExecutor` decode it on
L1, and the relayer rebuilds it in TypeScript. All three must agree byte for byte.

The byte layout is not decided yet.

## Fields

From "What's in a request" in the [Relayers design doc](https://claude.ai/artifact/PytTSTQLjR1FCdRuoUZvnh):

| Field | Notes |
| --- | --- |
| App | L2 address of the requesting app. |
| Request type | Selects the precondition: none, ERC20 balance, Outbox message. |
| Target | L1 address to call. |
| Calldata | Calldata for the target. The relayer may append data to it. |
| URL | Optional. Where the relayer fetches the data to append. |
| Gas | Gas required for the call. |
| Tip | AZTEC paid to the relayer on top of the gas cost. |
| Max AZTEC per gas | Cap on the price per gas unit paid to the relayer. |
| Latency tip | Optional. AZTEC paid to the first prover of the checkpoint, with its own expiration. |
| Deadline | Expiration of the request. The doc's agent notes suggest an L1 timestamp. |

## Open questions

- Whether fast-proof requests are a separate message type, or a latency tip on an exit.
- Whether the URL field and the appended calldata stay, which depends on Oxide sending the TEE signature in a second
  transaction.
