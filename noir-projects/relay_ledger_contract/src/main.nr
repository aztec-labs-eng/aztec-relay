use aztec::macros::aztec;

#[aztec]
pub contract RelayLedger {
    #[external("private")]
    fn request_relay_512(
        target: EthAddress,
        calldata_len: u32,
        calldata: [Field; RELAY_CALLDATA_FIELDS_512],
        outbox_message: Field,
        gas: u64,
        max_aztec_per_gas: u128,
        tip: u128,
        created_at: u64,
        deadline: u64,
        salt: Field,
    ) -> Field {}
}
