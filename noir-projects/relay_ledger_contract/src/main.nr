use aztec::macros::aztec;

#[aztec]
pub contract RelayLedger {
    use aztec::{
        macros::{events::event, functions::{external, only_self, view}, storage::storage},
        oracle::get_contract_instance::get_contract_instance,
        protocol::{address::{AztecAddress, EthAddress}, traits::{Serialize, ToField}},
        state_vars::{Map, PublicMutable},
    };
    use relay_lib::{credit_content, hash_calldata, RELAY_CALLDATA_FIELDS, RELAY_PAYLOAD_FIELDS, RelayRequest};

    #[event]
    struct RelayRequested {}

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

    // Requests an L1 call to `target`, debits the caller by the most that the request can cost, and returns the
    // request id. `SPEC.md` describes the request fields. The other arguments:
    // - `calldata`: the calldata in chunks of 31 bytes, `calldata_len` bytes in total.
    // - `precondition_message`: an L2-to-L1 message that the call consumes.
    // - `precondition_message_tx`: the L2 tx that sent that message. None means this tx.
    //
    // TODO: Replace the 17-field size with the sizes the zk.money currently broadcasts through Broadcaster.nr: 67 fields
    // (2,077 bytes, `broadcast_l1_operation_2k`), 133 fields (4,123 bytes, `_4k`) and two operations of 67 fields in one
    // call (`_pair_2k`, since a sponsored tx carries at most 5 calls).
    // TODO: With the new design we don't need the `_pair_2k` functions as that is only used as we broadcast one l1 op
    // for multiple tokens
    #[external("private")]
    fn request_relay_17_fields(
        target: EthAddress,
        calldata_len: u32,
        calldata: [Field; RELAY_CALLDATA_FIELDS],
        precondition_message: Option<Field>,
        precondition_message_tx: Option<Field>,
        gas: u64,
        max_aztec_per_gas: u128,
        tip: u128,
        deadline: u64,
        salt: Field,
    ) -> Field {
        // An L1 `address` cannot hold more than 160 bits, so a larger target would give an id that L1 cannot rebuild.
        target.validate();
        let request = RelayRequest {
            app: self.msg_sender(),
            target,
            calldata_hash: hash_calldata(calldata, calldata_len),
            gas,
            max_aztec_per_gas,
            tip,
            deadline,
            salt,
        };
        let request_id = request.id();
        self.context.push_nullifier_unsafe(request_id);
        self.context.message_portal(vault(self.address), request_id);

        let payload: [Field; RELAY_PAYLOAD_FIELDS] = [target.to_field(), calldata_len as Field]
            .concat(precondition_message.serialize())
            .concat(precondition_message_tx.serialize())
            .concat([gas as Field, max_aztec_per_gas as Field, tip as Field, deadline as Field, salt]);
        // Free DA hack: Append the payload and calldata to the args while `_request_relay` doesn't read them (no extra
        // args hashing) and have the relayers read the data from the tx object.
        let debit = RelayLedger::at(self.address)._request_relay(request.app, request.max_cost());
        self.context.call_public_function(
            self.address,
            debit.selector,
            debit.args.concat(payload).concat(calldata),
            false,
        );
        request_id
    }

    #[external("public")]
    #[only_self]
    fn _request_relay(app: AztecAddress, max_cost: u128) {
        let balance = self.storage.balances.at(app);
        balance.write(balance.read() - max_cost);
        self.emit(RelayRequested {});
    }

    #[external("public")]
    #[view]
    fn balance_of(app: AztecAddress) -> u128 {
        self.storage.balances.at(app).read()
    }

    #[contract_library_method]
    fn vault(ledger: AztecAddress) -> EthAddress {
        EthAddress::from_field(get_contract_instance(ledger).immutables_hash)
    }
}
