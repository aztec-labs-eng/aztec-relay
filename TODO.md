# TODO and plan until prod

This plan covers what needs to get done until we get the new relayers to prod and the rollout plan.

## Tasks in this repo

- AR1 - Finish the precondition tx hash work
- AR2 - Finish 2 submitters work
- AR3 - Test it all really works post-glamsterdam
- AR4 - Support various payload sizes in RelayLedger.nr and the rest
- AR5 - Have relayer retain the necessary state across restarts
    - Could we afford not having a real db and just recover info from chain? Maybe we could store just the cursor?
- AR6 - Figure out deployments, how the relayer code is released and run by the relayer operators (include operator runbook)
- AR7 - Figure out from where the apps are supposed to obtain the contract addresses

## zk.money/oxide tasks

- ZK1 - Have the UI broadcast relay request just in time - in a block-the-UI way as opposed to ahead of time as we do for SIPAs
- ZK2 - Have the frontend fetch the TEE finalization signature (this is currently done by the old relayers)
    - Note that his will force 2 L2 txs exit flow (it's currently one L2 tx)
- ZK3 - Have zk.money watch the fpc funder and submit the sweep request (as opposed to the relayer needing to watch this)
- ZK4 - Figure out new FPC design and implement it
- ZK5 - Transform the FPC funder into a some kind of pool contract that funds both RelayVault.sol and the FPC
    - This needs designing as its desirable to intelligently balance the flow of funds between the vault and the FPC
- ZK6 - Have all of zk.money use the new relayers for everything but the fast proofs
    - This will almost certainly uncover issues in the relayer so expect to upstream fixes as necessary

## Rollout plan pt. 1

The following will be done first and all of it can be done in parallel:
- Implement and ship ZK1 to prod
- Implement all the relayer tasks
- Implement ZK2-5 and merge it all to `new-relayers` branch

Since we have AI the following rollout plan seems feasible:
1. Deploy all the aztec-relay infra on mainnet,
2. do a new deployment of zk.money that will include also the new contracts (they will not be used by prod yet),
3. now all the contract addresses are available so we can proceed with implementing ZK6 and merging that to the `new-relayers` branch,
4. deposit initial funds to the Vault/FPC,
5. spin up our own relayer on mainframe,
6. create a preview of the `new-relayers` branch and thoroughly test it over several days,
7. have relayer operators spin up the new relayer while ensuring some old relayers keep on running (for fast proofs),
8. stop our mainframe relayer,
9. merge `new-relayers` branch and ship to prod.

## Rollout plan pt. 2

This is not that relevant now but the latency tips could be shipped in a followup release:

1. Figure out latency tips,
2. implement them,
3. redeploy relayer stuff,
4. refund the FPC and vault,
5. have some relayer operators upgrade,
6. have a zk.money preview using new relayers for latency tips and test it all works,
7. ship the preview to prod,
8. have all the relayers upgrade to the newest version and ship to prod.

## To discuss

We have agents so maybe having the rollout have 2 parts is a waste of time and we can just simplify and ship it at once?


PROMPT TO TRY:
I want to try swarm riding as described in https://www.paradigm.xyz/writing/swarms to finish all the work described in TODO.md (including latency tips) that is relevant to this repo. Propose a plan that will leverage latest swarm riding best practices to achieve it all in the best possible manner and write the plan into an md file in the repo root.