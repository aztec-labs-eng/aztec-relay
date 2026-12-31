use crate::{relay::RelayParams, RelayLedger};
use aztec::{protocol::address::EthAddress, test::helpers::test_environment::TestEnvironment};

#[test(should_fail_with = "Deadline too far in the future")]
unconstrained fn deadline_beyond_a_day() {
    request(2 * 24 * 3600, 0);
}

#[test(should_fail_with = "Insufficient relay balance")]
unconstrained fn cost_above_the_balance() {
    request(3600, 1);
}

unconstrained fn request(lifetime: u64, relay_tip: u128) {
    let mut env = TestEnvironment::new();
    let app = env.create_light_account();
    let ledger = env.deploy("RelayLedger").without_initializer();
    let params = RelayParams {
        target: EthAddress::zero(),
        selector: 0,
        args_hash: 0,
        args_len: 0,
        precondition_message: Option::none(),
        precondition_message_tx: Option::none(),
        gas_limit: 0,
        max_aztec_per_gas: 0,
        max_priority_aztec_per_gas: 0,
        relay_tip,
        deadline: env.last_block_timestamp() + lifetime,
        latency_tip: 0,
        latency_deadline: 0,
        salt: 0,
    };
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_16_fields(params, [0; 16]));
}
