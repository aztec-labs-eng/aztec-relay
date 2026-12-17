// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayCall, RelayLib, RelayReceipt, RelayRequest} from "@core/RelayLib.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

contract RelayExecutor is IRelayExecutor {
  uint256 internal constant CALL_GAS_BUFFER = 10_000;

  IRollup public immutable ROLLUP;

  // A receipt has two purposes:
  // 1. Payment: it names the one relayer that can claim the request, and the gas payment.
  // 2. Preventing re-execution: a request that has a receipt can never run again. Otherwise a second relayer could
  //    re-execute it and take the payment, and the relayer whose run is not paid would lose its gas.
  // For the second purpose, receipts are keyed by request id alone, and every execution writes one, even that of
  // `executeAndClaim`, which pays at once.
  mapping(bytes32 requestId => RelayReceipt) public receipts;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function execute(RelayCall calldata _call) external returns (uint256 gasPayment) {
    RelayRequest calldata request = _call.request;
    require(block.timestamp <= request.deadline, Expired());
    // The executor derives the id itself, so a receipt or `CallExecuted` of an id means that request's call ran.
    require(Hash.sha256ToField(_call.args) == request.argsHash, ArgsMismatch());
    bytes32 id = RelayLib.requestId(request);
    // The receipt of an earlier execution prevents re-execution.
    require(receipts[id].relayer == address(0), AlreadyExecuted());
    bytes memory data = bytes.concat(bytes4(request.selector), _call.args);
    if (request.hasPrecondition) {
      // The request is preconditioned, so we append the precondition message Outbox witness.
      data = bytes.concat(data, RelayLib.witnessArgs(_call.args.length, _call.preconditionWitness));
    }
    address target = request.target;
    uint256 gasLimit = request.gasLimit;
    require(gasleft() >= gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas());
    uint256 before = gasleft();
    bool ok;
    assembly ("memory-safe") {
      ok := call(gasLimit, target, 0, add(data, 0x20), mload(data), 0, 0)
    }
    uint256 left = gasleft();
    require(ok, CallFailed());
    uint256 gasUsed = before - left;
    gasPayment =
      RelayLib.gasPayment(request, gasUsed, block.basefee, EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset()));
    receipts[id] = RelayReceipt(msg.sender, SafeCast.toUint96(gasPayment));
    emit CallExecuted(id, gasUsed);
  }
}
