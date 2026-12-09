# TODO and plan until prod

This plan covers what needs to get done until we get the new relayers to prod and the rollout plan.

## Tasks in this repo

- AR2 - Figure out deployments, how the relayer code is released and run by the relayer operators (include operator runbook)
    - The runbook covers running a prover node next to the relayer to earn latency tips
- AR3 - Figure out from where the apps are supposed to obtain the contract addresses

## zk.money/oxide tasks

- ZK1 - Have the UI broadcast relay request just in time
      - implement this as late as possible to not deteriorate UX unnecessarily soon
      - https://linear.app/aztec-labs/issue/OX-2624/wallet-broadcast-sipa-sweeps-only-after-funds-arrive-and-drop-the-sipa
- ZK2 - Have the frontend fetch the TEE finalization signature (this is currently done by the old relayers)
    - Note that his will force 2 L2 txs exit flow (it's currently one L2 tx)
- ZK3 - Have zk.money watch the fpc funder and submit the sweep request (as opposed to the relayer needing to watch this)
- ZK4 - Figure out new FPC design and implement it
- ZK5 - Transform the FPC funder into a some kind of pool contract that funds both RelayVault.sol and the FPC
    - This needs designing as its desirable to intelligently balance the flow of funds between the vault and the FPC
- ZK6 - Have all of zk.money use the new relayers for everything
    - This will almost certainly uncover issues in the relayer so expect to upstream fixes as necessary
    - This includes setting latency tips on exits

## Rollout plan

The following will be done first and all of it can be done in parallel:
- Implement and ship ZK1 to prod
- Implement all the relayer tasks
- Implement ZK2-5 and merge it all to `new-relayers` branch

Then we roll out twice: first on Sepolia, where the prover node is easy to test, and then on mainnet.

### Sepolia

1. Deploy all the aztec-relay infra on Sepolia,
2. do a new Sepolia deployment of zk.money that will include also the new contracts,
3. now all the Sepolia contract addresses are available so we can proceed with implementing ZK6 and merging that to the `new-relayers` branch,
4. deposit initial funds to the Sepolia Vault/FPC,
5. spin up our own Sepolia relayer and prover node on mainframe,
6. create a Sepolia preview of the `new-relayers` branch and thoroughly test it over several days, latency tips included.

### Mainnet

1. Deploy all the aztec-relay infra on mainnet,
2. do a new mainnet deployment of zk.money that will include also the new contracts (they will not be used by prod yet),
3. add the mainnet contract addresses to the `new-relayers` branch,
4. deposit initial funds to the mainnet Vault/FPC,
5. spin up our own mainnet relayer on mainframe,
6. create a mainnet preview of the `new-relayers` branch and thoroughly test it (latency tips will not work here yet since there is no mainnet prover connected but it's ok since sepolia should test that sufficiently and it's that bad if it breaks in prod)
7. have relayer operators spin up the new relayer, some of them with a prover node, while ensuring some old relayers keep on running to keep the old version alive for a bit,
8. stop our mainframe relayer,
9. merge `new-relayers` branch and ship to prod.

## Followup work
- Sanctions screening
- Persist the relayer's latency tips across restarts
    - After a restart the scan starts at the proven tip, so a latency tip proven but not yet claimed is never claimed
    - This was not implemented yet as this would not be needed if we manage to submit the proof and claim the
      latency tips in one tx, as described in [Possible future redesign](./SPEC.md#possible-future-redesign)
- Allow withdrawing from vault? (could be useful to migrate funds to new version)
- Better relayer store than a simple JSON?
- Consider replacing the relayer's `PROVING_COST_PER_CHECKPOINT` with a flat minimum profit per proof
    - The off-chain proving costs cents per proof, little next to the L1 gas and the race between provers, so one
      margin can cover it, the cost of a lost race and the error of the gas model
- Who will be pushing the remainders back to the app? Shall we have the relayers do it as well?