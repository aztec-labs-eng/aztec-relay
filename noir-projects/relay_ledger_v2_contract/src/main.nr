pub mod relay;
mod test;

use aztec::macros::aztec;

#[aztec]
pub contract RelayLedgerV2 {
    use crate::relay::{credit_content, message_content, RelayParams, RelayRequest};
    use aztec::{
        context::PrivateContext,
        macros::{events::event, functions::{external, only_self, view}, storage::storage},
        oracle::get_contract_instance::{get_contract_instance, get_contract_instance_immutables_hash_avm},
        protocol::{address::{AztecAddress, EthAddress}, constants::MAX_TX_LIFETIME, traits::Serialize},
        state_vars::{Map, PublicMutable},
    };

    #[event]
    struct RelayRequested {
        request_id: Field,
        seq: u64,
    }

    #[storage]
    struct Storage<Context> {
        balances: Map<AztecAddress, PublicMutable<u128, Context>, Context>,
        next_seq: PublicMutable<u64, Context>,
    }

    #[external("private")]
    fn credit(app: AztecAddress, amount: u128, message_leaf_index: Field) {
        self.context.consume_l1_to_l2_message(credit_content(app, amount), [0], vault(self.address), message_leaf_index);
        self.enqueue_self._credit(app, amount);
    }

    #[external("public")]
    #[only_self]
    fn _credit(app: AztecAddress, amount: u128) {
        let balance = self.storage.balances.at(app);
        balance.write(balance.read() + amount);
    }

    #[external("private")]
    fn request_relay_16_fields(params: RelayParams, args: [Field; 16]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_32_fields(params: RelayParams, args: [Field; 32]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_64_fields(params: RelayParams, args: [Field; 64]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_128_fields(params: RelayParams, args: [Field; 128]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_256_fields(params: RelayParams, args: [Field; 256]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_512_fields(params: RelayParams, args: [Field; 512]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_1024_fields(params: RelayParams, args: [Field; 1024]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("private")]
    fn request_relay_2048_fields(params: RelayParams, args: [Field; 2048]) -> Field {
        request_relay(self.context, params, args)
    }

    #[external("public")]
    #[only_self]
    fn _request_relay(app: AztecAddress, max_cost: u128, request_id: Field) {
        let balance = self.storage.balances.at(app);
        balance.write(balance.read() - max_cost);
        let seq = self.storage.next_seq.read();
        self.storage.next_seq.write(seq + 1);
        let vault = EthAddress::from_field(
            get_contract_instance_immutables_hash_avm(self.address).unwrap(),
        );
        self.context.message_portal(vault, message_content(request_id, seq));
        self.emit(RelayRequested { request_id, seq });
    }

    #[external("public")]
    #[view]
    fn next_seq() -> u64 {
        self.storage.next_seq.read()
    }

    #[external("public")]
    #[view]
    fn balance_of(app: AztecAddress) -> u128 {
        self.storage.balances.at(app).read()
    }

    #[contract_library_method]
    fn request_relay<let N: u32>(context: &mut PrivateContext, params: RelayParams, args: [Field; N]) -> Field {
        params.target.validate();
        let now = context.get_anchor_block_header().timestamp();
        assert(params.deadline <= now + MAX_TX_LIFETIME, "Deadline too far in the future");
        let ledger = context.this_address();
        let request = RelayRequest {
            app: context.maybe_msg_sender().unwrap(),
            target: params.target,
            selector: params.selector,
            args_hash: params.args_hash,
            has_precondition: params.precondition_message.is_some(),
            gas_limit: params.gas_limit,
            max_aztec_per_gas: params.max_aztec_per_gas,
            relay_tip: params.relay_tip,
            deadline: params.deadline,
            latency_tip: params.latency_tip,
            latency_deadline: params.latency_deadline,
            salt: params.salt,
        };
        let request_id = request.id();
        context.push_nullifier_unsafe(request_id);

        let debit = RelayLedgerV2::at(ledger)._request_relay(request.app, request.max_cost(), request_id);
        context.call_public_function(ledger, debit.selector, debit.args.concat(params.serialize()).concat(args), false);
        request_id
    }

    #[contract_library_method]
    fn vault(ledger: AztecAddress) -> EthAddress {
        EthAddress::from_field(get_contract_instance(ledger).immutables_hash)
    }
}
