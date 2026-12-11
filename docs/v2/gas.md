# Relay v2 gas

These figures are from pq-relay (`l1-contracts/gas/relay-v2.md` at de3ef17). They are receipts of transactions replayed on `anvil --hardfork amsterdam` from a forge state dump, with the contracts compiled with solc 0.8.33, `via_ir` and 2,000 optimizer runs. This repository compiles v2 with solc 0.8.30, `via_ir` and 100 optimizer runs, so the figures here are close but not exact. The 4337-op columns of the source, which use pq-relay's accounts, are left out.

Conditions: every contract is warm, the base fee is 0 (so the gas payment is 0 and only tips are paid), and the bitmap word that the requests use exists already.

## Execute + settle, gas a request

20 plain calls, in batches of 1, 2, 5 and 10, then one settle (v2) or one claim (v1) of all 20.

| Batch size | v1: execute + claim | v2, compact: execute + settle |
| --- | --- | --- |
| 1 | 144,688 + 66,504 = **211,192** | 63,845 + 24,479 = **88,324** |
| 2 | 77,841 + 68,552 = **146,393** | 37,736 + 21,891 = **59,627** |
| 5 | 46,878 + 72,648 = **119,526** | 22,367 + 19,190 = **41,557** |
| 10 | 44,943 + 74,696 = **119,639** | 17,097 + 17,813 = **34,910** |

- v1's claim of 20 requests is at the calldata floor. v1's claim also consumes each request's Outbox message. The stub Outbox makes that free here; the live Outbox adds up to about 18.3k a request.
- v2's settle checks the Outbox multiproof itself, so its Outbox cost is in the figure. The settler is the payee, so the 2% fee stays with it.
- The v2 figures use `executeCompact`. `RelayerV2` sends `executeBatch`, which carries the full request and costs more calldata a request.

## Settle, gas a request, by requests in the epoch

One settle transaction, plain calls.

| Requests in the epoch | In batches of 5 | In batches of 1 |
| --- | --- | --- |
| 5 | 175,105 / 5 = **35,021** | |
| 20 | 383,457 / 20 = **19,173** | 488,412 / 20 = **24,421** |
| 50 | 875,019 / 50 = **17,500** | 1,117,539 / 50 = **22,351** |
| 100 | 1,644,038 / 100 = **16,440** | |
| 500 | 8,312,511 / 500 = **16,625** | |

- The bitmap by sequence number: a settle of 1 request costs 97,406 when its 32-byte word exists and 195,326 when it makes the word (97,920 state gas). A word holds 128 requests (2 bits each: settled or refunded), so the new word adds about 765 gas a request over time.
- One settle transaction can take several epochs (one Outbox multiproof each), so a settler that waits until near the end of the 1-day window spreads the 15,000 base cost over more requests.

## Withdraw

`withdraw(amount, to)` by the payee: 60,343 gas to an address that already holds the token, 158,263 to one that does not (a new balance slot).
