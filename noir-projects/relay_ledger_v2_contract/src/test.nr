use crate::{relay::{message_content, RelayParams}, RelayLedgerV2};
use aztec::{protocol::address::EthAddress, test::helpers::test_environment::{DeployOptions, TestEnvironment}};

global VAULT: Field = 0x00000000000000000000000000000000000000000000000000000000000ba017;

unconstrained fn params(deadline: u64, salt: Field) -> RelayParams {
    RelayParams {
        target: EthAddress::zero(),
        selector: 0,
        args_hash: 0,
        args_len: 0,
        precondition_message: Option::none(),
        precondition_message_tx: Option::none(),
        gas_limit: 0,
        max_aztec_per_gas: 0,
        relay_tip: 0,
        deadline,
        latency_tip: 0,
        latency_deadline: 0,
        salt,
    }
}

#[test(should_fail_with = "Deadline too far in the future")]
unconstrained fn deadline_beyond_a_day() {
    let mut env = TestEnvironment::new();
    let app = env.create_light_account();
    let ledger =
        env.deploy_opts(DeployOptions::new().with_immutables_hash(VAULT), "RelayLedgerV2").without_initializer();
    let p = params(env.last_block_timestamp() + 2 * 24 * 3600, 0);
    let _ = env.call_private(app, RelayLedgerV2::at(ledger).request_relay_16_fields(p, [0; 16]));
}

#[test]
unconstrained fn requests_get_sequential_numbers() {
    let mut env = TestEnvironment::new();
    let app = env.create_light_account();
    let ledger =
        env.deploy_opts(DeployOptions::new().with_immutables_hash(VAULT), "RelayLedgerV2").without_initializer();
    assert_eq(env.view_public(RelayLedgerV2::at(ledger).next_seq()), 0);
    let deadline = env.last_block_timestamp() + 3600;
    let first = env.call_private(app, RelayLedgerV2::at(ledger).request_relay_16_fields(params(deadline, 1), [0; 16]));
    let second = env.call_private(app, RelayLedgerV2::at(ledger).request_relay_16_fields(params(deadline, 2), [0; 16]));
    assert(first != second);
    assert_eq(env.view_public(RelayLedgerV2::at(ledger).next_seq()), 2);
    assert(message_content(first, 0) != message_content(first, 1));
    assert(message_content(first, 0) != message_content(second, 0));
}
