pub mod relay;
mod test;

use aztec::macros::aztec;

#[aztec]
pub contract RelayLedger {
    use crate::relay::{credit_content, RelayParams, RelayRequest};
    use aztec::{
        context::PrivateContext,
        macros::{events::event, functions::{external, only_self, view}, storage::storage},
        oracle::get_contract_instance::get_contract_instance,
        protocol::{address::{AztecAddress, EthAddress}, constants::MAX_TX_LIFETIME, traits::Serialize},
        state_vars::{Map, PublicMutable},
    };

    #[event]
    struct RelayRequested {
        request: RelayRequest,
    }

    #[storage]
    struct Storage<Context> {
        balances: Map<AztecAddress, PublicMutable<u128, Context>, Context>,
    }

    // Step 2 of 2: consumes the credit message that `RelayVault.deposit` or `RelayVault.pushRemainder` sent on L1.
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

    // Each function below requests an L1 call to `params.target`, debits the caller by the most that the request can
    // cost, and returns the request id. There is one function per size of `args`, and a request uses the smallest that
    // holds its arguments. `SPEC.md` describes the request fields. The other arguments:
    // - `args`: the arguments of the call after its selector, in chunks of 31 bytes, `params.args_len` bytes in total.
    //   The ledger does not check them against `params.args_hash`. A relayer does.
    // - `params.precondition_message`: an L2-to-L1 message that the call consumes. The executor appends its witness to
    //   `args`.
    // - `params.precondition_message_tx`: the L2 tx that sent that message. None means this tx.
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
    fn _request_relay(request: RelayRequest, max_cost: u128) {
        let balance = self.storage.balances.at(request.app);
        let available = balance.read();
        assert(available >= max_cost, "Insufficient relay balance");
        balance.write(available - max_cost);
        self.emit(RelayRequested { request });
    }

    #[external("public")]
    #[view]
    fn balance_of(app: AztecAddress) -> u128 {
        self.storage.balances.at(app).read()
    }

    // Not `#[internal]` because internal functions cannot be generic.
    #[contract_library_method]
    fn request_relay<let N: u32>(context: &mut PrivateContext, params: RelayParams, args: [Field; N]) -> Field {
        // An L1 `address` cannot hold more than 160 bits, so a larger target would give an id that L1 cannot rebuild.
        params.target.validate();
        // The deadline is at most a day away.
        let now = context.get_anchor_block_header().timestamp();
        assert(params.deadline <= now + MAX_TX_LIFETIME, "Deadline too far in the future");
        let ledger = context.this_address();
        let request = RelayRequest {
            app: context.maybe_msg_sender().unwrap(),
            target: params.target,
            selector: params.selector,
            args_hash: params.args_hash,
            args_len: params.args_len,
            has_precondition: params.precondition_message.is_some(),
            gas_limit: params.gas_limit,
            max_aztec_per_gas: params.max_aztec_per_gas,
            max_priority_aztec_per_gas: params.max_priority_aztec_per_gas,
            relay_tip: params.relay_tip,
            deadline: params.deadline,
            latency_tip: params.latency_tip,
            latency_deadline: params.latency_deadline,
            salt: params.salt,
        };
        let request_id = request.id();
        context.push_nullifier_unsafe(request_id);
        context.message_portal(vault(ledger), request_id);

        // Free DA hack: Append the precondition and `args` to the debit's arguments while `_request_relay` doesn't read
        // them (no extra args hashing) and have the relayers read the data from the tx object.
        let debit = RelayLedger::at(ledger)._request_relay(request, request.max_cost());
        // The other params are already in `request` that gets emitted as a real public event.
        let precondition = params.precondition_message.serialize().concat(params.precondition_message_tx.serialize());
        context.call_public_function(ledger, debit.selector, debit.args.concat(precondition).concat(args), false);
        request_id
    }

    #[contract_library_method]
    fn vault(ledger: AztecAddress) -> EthAddress {
        EthAddress::from_field(get_contract_instance(ledger).immutables_hash)
    }
}
