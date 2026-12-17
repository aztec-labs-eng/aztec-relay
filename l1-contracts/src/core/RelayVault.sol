// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IProofTimestamper} from "@core/interfaces/IProofTimestamper.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {IRelayVault} from "@core/interfaces/IRelayVault.sol";
import {Claim, Execution, OutboxWitness, RelayLib, RelayReceipt, RelayRequest} from "@core/RelayLib.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

contract RelayVault is IRelayVault {
  using SafeERC20 for IERC20;

  bytes32 internal constant ZERO_SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;
  uint256 internal constant EPOCH_OUT_HASH_TREE_HEIGHT = 5;

  IERC20 public immutable AZTEC;
  IRollup public immutable ROLLUP;
  IInbox public immutable INBOX;
  IOutbox public immutable OUTBOX;
  IRelayExecutor public immutable EXECUTOR;
  IProofTimestamper public immutable TIMESTAMPER;
  uint256 public immutable VERSION;
  uint256 public immutable CLAIM_WINDOW;
  bytes32 public immutable LEDGER;

  mapping(bytes32 app => uint256 amount) public remainders;

  constructor(IRelayExecutor _executor, IProofTimestamper _timestamper, bytes32 _ledger, uint256 _claimWindow) {
    IRollup rollup = _executor.ROLLUP();
    require(address(_timestamper.ROLLUP()) == address(rollup), RollupMismatch());
    AZTEC = rollup.getFeeAsset();
    ROLLUP = rollup;
    INBOX = rollup.getInbox();
    OUTBOX = rollup.getOutbox();
    VERSION = rollup.getVersion();
    EXECUTOR = _executor;
    TIMESTAMPER = _timestamper;
    CLAIM_WINDOW = _claimWindow;
    LEDGER = _ledger;
  }

  /// @notice Pulls the fee asset from the caller and credits it to the app's L2 balance.
  /// @dev Step 1 of 2: sends the credit message. `RelayLedger.credit` consumes it on L2.
  function deposit(bytes32 _app, uint256 _amount) external {
    AZTEC.safeTransferFrom(msg.sender, address(this), _amount);
    _credit(_app, _amount);
  }

  /// @notice Pays the caller for requests it executed earlier, each proven by its receipt in the executor.
  function claim(Claim[] calldata _claims) external returns (uint256 total) {
    for (uint256 i = 0; i < _claims.length; i++) {
      RelayRequest calldata request = _claims[i].request;
      bytes32 id = RelayLib.requestId(request);
      _consume(id, _claims[i].outbox);

      (uint64 gasUsed, uint96 baseFee, uint96 ethPerFeeAsset) = EXECUTOR.receipts(msg.sender, id);
      require(gasUsed != 0, ReceiptNotFound(i));
      total += _settle(id, request, _claims[i].outbox, RelayReceipt(gasUsed, baseFee, ethPerFeeAsset));
    }
    AZTEC.safeTransfer(msg.sender, total);
  }

  /// @notice Executes the request and pays the caller for it in the same transaction.
  function executeAndClaim(Execution calldata _execution) external returns (uint256 payment) {
    RelayRequest calldata request = _execution.call.request;
    bytes32 id = RelayLib.requestId(request);
    _consume(id, _execution.outbox);
    payment = _settle(id, request, _execution.outbox, EXECUTOR.executeWithoutReceipt(_execution.call));
    AZTEC.safeTransfer(msg.sender, payment);
  }

  /// @notice Returns an unclaimed request's payment to its app's remainder once the claim window has passed.
  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external {
    require(block.timestamp > RelayLib.lastDeadline(_request) + CLAIM_WINDOW, RefundTooEarly());
    bytes32 id = RelayLib.requestId(_request);
    _consume(id, _witness);
    uint256 amount = RelayLib.maxGasPayment(_request) + _request.relayTip;
    address prover = latencyTipProver(_request, _witness);
    if (prover == address(0)) {
      amount += _request.latencyTip;
    } else {
      emit LatencyTipPaid(id, prover, _request.latencyTip);
      AZTEC.safeTransfer(prover, _request.latencyTip);
    }
    remainders[_request.app] += amount;
    emit Refunded(id, amount);
  }

  /// @notice Credits the app's whole remainder back to its L2 balance.
  /// @dev Step 1 of 2: sends the credit message. `RelayLedger.credit` consumes it on L2.
  function pushRemainder(bytes32 _app) external {
    uint256 amount = remainders[_app];
    require(amount > 0, NothingToPush());
    remainders[_app] = 0;
    _credit(_app, amount);
  }

  function latencyTipProver(RelayRequest calldata _request, OutboxWitness calldata _witness)
    public
    view
    returns (address)
  {
    if (_request.latencyTip == 0) {
      return address(0);
    }
    uint256 firstInEpoch = TIMESTAMPER.firstCheckpoints(_witness.epoch);
    uint256 checkpoint = firstInEpoch + (_witness.leafIndex >> (_witness.path.length - EPOCH_OUT_HASH_TREE_HEIGHT));
    if (firstInEpoch == 0 || !TIMESTAMPER.provenInTime(checkpoint, _request.latencyDeadline)) {
      return address(0);
    }
    return ROLLUP.getFirstProvenBy(checkpoint);
  }

  function _settle(
    bytes32 _requestId,
    RelayRequest calldata _request,
    OutboxWitness calldata _witness,
    RelayReceipt memory _receipt
  ) internal returns (uint256 payment) {
    uint256 gasPayment = RelayLib.gasPayment(_request, _receipt.gasUsed, _receipt.baseFee, _receipt.ethPerFeeAsset);
    uint256 remainder = RelayLib.maxGasPayment(_request) - gasPayment;
    payment = gasPayment + _request.relayTip;
    address prover = latencyTipProver(_request, _witness);
    if (prover == address(0)) {
      remainder += _request.latencyTip;
    } else {
      emit LatencyTipPaid(_requestId, prover, _request.latencyTip);
      if (prover == msg.sender) {
        payment += _request.latencyTip;
      } else {
        AZTEC.safeTransfer(prover, _request.latencyTip);
      }
    }
    remainders[_request.app] += remainder;
    emit Claimed(_requestId, msg.sender, payment);
  }

  function _consume(bytes32 _content, OutboxWitness calldata _witness) internal {
    OUTBOX.consume(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor(LEDGER, VERSION),
        recipient: DataStructures.L1Actor(address(this), block.chainid),
        content: _content
      }),
      _witness.epoch,
      _witness.numCheckpointsInEpoch,
      _witness.leafIndex,
      _witness.path
    );
  }

  function _credit(bytes32 _app, uint256 _amount) internal {
    (bytes32 messageHash, uint256 messageIndex) = INBOX.sendL2Message(
      DataStructures.L2Actor(LEDGER, VERSION), RelayLib.creditContent(_app, _amount), ZERO_SECRET_HASH
    );
    emit Credited(_app, _amount, messageHash, messageIndex);
  }
}
