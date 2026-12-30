use crate::{relay::RelayParams, RelayLedger};
use aztec::{protocol::address::EthAddress, test::helpers::test_environment::TestEnvironment};

#[test(should_fail_with = "Deadline too far in the future")]
unconstrained fn deadline_beyond_a_day() {
    request_relay(2 * 24 * 3600, 0);
}

#[test(should_fail_with = "Latency deadline too far in the future")]
unconstrained fn latency_deadline_beyond_a_day() {
    request_relay(0, 2 * 24 * 3600);
}

unconstrained fn request_relay(deadline_in: u64, latency_deadline_in: u64) {
    let mut env = TestEnvironment::new();
    let app = env.create_light_account();
    let ledger = env.deploy("RelayLedger").without_initializer();
    let now = env.last_block_timestamp();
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
        relay_tip: 0,
        deadline: now + deadline_in,
        latency_tip: 0,
        latency_deadline: now + latency_deadline_in,
        salt: 0,
    };
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_16_fields(params, [0; 16]));
}
