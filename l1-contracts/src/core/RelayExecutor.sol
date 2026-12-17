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

  // Keyed by request id alone, so that a second relayer cannot re-execute a request and take its payment.
  mapping(bytes32 requestId => RelayReceipt) public receipts;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  // `execute` stores the receipt for a later `claim`. `executeAndClaim` pays at once and needs no stored receipt.
  function execute(RelayCall calldata _call) external returns (uint256 gasPayment) {
    bytes32 id;
    (id, gasPayment) = _execute(_call);
    receipts[id] = RelayReceipt(msg.sender, SafeCast.toUint96(gasPayment));
  }

  function executeWithoutReceipt(RelayCall calldata _call) external returns (uint256 gasPayment) {
    (, gasPayment) = _execute(_call);
  }

  function _execute(RelayCall calldata _call) internal returns (bytes32 id, uint256 gasPayment) {
    RelayRequest calldata request = _call.request;
    require(block.timestamp <= request.deadline, Expired());
    // The executor derives the id itself, so a receipt or `CallExecuted` of an id means that request's call ran.
    require(Hash.sha256ToField(_call.args) == request.argsHash, ArgsMismatch());
    id = RelayLib.requestId(request);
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
    emit CallExecuted(id, gasUsed);
  }
}
