// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IProofTimestamper} from "@core/interfaces/IProofTimestamper.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {IRelayVault} from "@core/interfaces/IRelayVault.sol";
import {
  Claim,
  Execution,
  HalfPaid,
  LatencyTipClaim,
  OutboxWitness,
  Payout,
  ReceiptWitness,
  RelayCall,
  RelayLib,
  RelayRequest
} from "@core/RelayLib.sol";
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
  mapping(bytes32 requestId => HalfPaid) public halfPaid;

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

  /// @notice Pays the caller for requests it executed earlier, each proven by a receipt in one of its batches.
  function claim(Claim[] calldata _claims) external returns (uint256 total) {
    for (uint256 i = 0; i < _claims.length; i++) {
      RelayRequest calldata request = _claims[i].request;
      ReceiptWitness calldata receipt = _claims[i].receipt;
      bytes32 id = RelayLib.requestId(request);
      _consumeOnce(id, request, _claims[i].outbox, Payout.Relay);

      bytes32 leaf = RelayLib.receiptLeaf(id, request.target, request.calldataHash, request.gasLimit, receipt.gasUsed);
      require(RelayLib.verify(leaf, receipt.leafIndex, receipt.path, receipt.receiptsRoot), ReceiptNotFound(i));
      uint256 batch = EXECUTOR.batches(RelayLib.batchKey(msg.sender, receipt.receiptsRoot));
      require(batch != 0, ReceiptNotFound(i));
      total += _settle(id, request, receipt.gasUsed, batch);
    }
    AZTEC.safeTransfer(msg.sender, total);
  }

  /// @notice Executes the requests and pays the caller for them in the same transaction.
  function executeAndClaim(Execution[] calldata _executions) external returns (uint256 total) {
    RelayCall[] memory calls = new RelayCall[](_executions.length);
    for (uint256 i = 0; i < _executions.length; i++) {
      RelayRequest calldata request = _executions[i].request;
      require(Hash.sha256ToField(_executions[i].prefix) == request.calldataHash, CalldataMismatch(i));
      bytes32 id = RelayLib.requestId(request);
      _consumeOnce(id, request, _executions[i].outbox, Payout.Relay);
      calls[i] =
        RelayCall(id, request.target, _executions[i].prefix, _executions[i].suffix, request.gasLimit, request.deadline);
    }

    (, uint256[] memory gasUsed, uint256 batch) = EXECUTOR.executeBatch(calls);
    for (uint256 i = 0; i < _executions.length; i++) {
      total += _settle(calls[i].requestId, _executions[i].request, gasUsed[i], batch);
    }
    AZTEC.safeTransfer(msg.sender, total);
  }

  /// @notice Returns an unclaimed request's full payment to its app's remainder once the claim window has passed.
  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external {
    require(block.timestamp > RelayLib.lastDeadline(_request) + CLAIM_WINDOW, RefundTooEarly());
    bytes32 id = RelayLib.requestId(_request);
    Payout paid = halfPaid[id].paid;
    if (paid == Payout.None) {
      _consume(id, _witness);
    } else {
      delete halfPaid[id];
    }
    uint256 amount = 0;
    if (paid != Payout.Relay) {
      amount += RelayLib.maxGasPayment(_request) + _request.relayTip;
    }
    if (paid != Payout.LatencyTip) {
      amount += _request.latencyTip;
    }
    remainders[_request.app] += amount;
    emit Refunded(id, amount);
  }

  function claimLatencyTips(LatencyTipClaim[] calldata _claims) external returns (uint256 total) {
    for (uint256 i = 0; i < _claims.length; i++) {
      RelayRequest calldata request = _claims[i].request;
      bytes32 id = RelayLib.requestId(request);
      (Epoch epoch, uint256 indexInEpoch) = _consumeOnce(id, request, _claims[i].outbox, Payout.LatencyTip);

      uint256 firstInEpoch = TIMESTAMPER.firstCheckpoints(epoch);
      uint256 checkpoint = firstInEpoch + indexInEpoch;
      require(firstInEpoch != 0 && TIMESTAMPER.provenInTime(checkpoint, request.latencyDeadline), NotProvenInTime(i));
      require(ROLLUP.getFirstProvenBy(checkpoint) == msg.sender, NotFirstProver(i));
      total += request.latencyTip;
      emit LatencyTipClaimed(id, msg.sender, request.latencyTip);
    }
    AZTEC.safeTransfer(msg.sender, total);
  }

  /// @notice Credits the app's whole remainder back to its L2 balance.
  /// @dev Step 1 of 2: sends the credit message. `RelayLedger.credit` consumes it on L2.
  function pushRemainder(bytes32 _app) external {
    uint256 amount = remainders[_app];
    require(amount > 0, NothingToPush());
    remainders[_app] = 0;
    _credit(_app, amount);
  }

  function _settle(bytes32 _requestId, RelayRequest calldata _request, uint256 _gasUsed, uint256 _batch)
    internal
    returns (uint256 payment)
  {
    (uint256 time, uint256 baseFee, uint256 ethPerFeeAsset) = RelayLib.unpackBatch(_batch);
    require(time <= _request.deadline, ReceiptAfterDeadline(_requestId));
    uint256 gasPayment = RelayLib.gasPayment(_request, _gasUsed, baseFee, ethPerFeeAsset);
    remainders[_request.app] += RelayLib.maxGasPayment(_request) - gasPayment;
    payment = gasPayment + _request.relayTip;
    emit Claimed(_requestId, msg.sender, payment);
  }

  // A request with a latency tip pays twice, a relay payout and a latency tip, but the Outbox lets its message
  // be consumed only once. The first payout consumes it and records itself in `halfPaid`, and the second
  // payout uses that record instead.
  function _consumeOnce(bytes32 _id, RelayRequest calldata _request, OutboxWitness calldata _witness, Payout _payout)
    internal
    returns (Epoch epoch, uint256 indexInEpoch)
  {
    if (_request.latencyTip == 0) {
      require(_payout == Payout.Relay, NoLatencyTip(_id));
      _consume(_id, _witness);
      return (epoch, indexInEpoch);
    }
    HalfPaid memory half = halfPaid[_id];
    if (half.paid != Payout.None) {
      require(half.paid != _payout, AlreadyPaid(_id));
      delete halfPaid[_id];
      return (Epoch.wrap(half.epoch), half.indexInEpoch);
    }
    _consume(_id, _witness);
    epoch = _witness.epoch;
    indexInEpoch = _witness.leafIndex >> (_witness.path.length - EPOCH_OUT_HASH_TREE_HEIGHT);
    halfPaid[_id] = HalfPaid(_payout, uint64(Epoch.unwrap(epoch)), uint8(indexInEpoch));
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
