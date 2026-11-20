// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {IRelayVault} from "@core/interfaces/IRelayVault.sol";
import {
  ClaimItem,
  ExecuteAndClaimItem,
  OutboxWitness,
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

  IERC20 public immutable AZTEC;
  IInbox public immutable INBOX;
  IOutbox public immutable OUTBOX;
  IRelayExecutor public immutable EXECUTOR;
  uint256 public immutable VERSION;
  uint256 public immutable CLAIM_WINDOW;
  address public immutable DEPLOYER;

  bytes32 public ledger;
  mapping(bytes32 app => uint256 amount) public remainders;

  constructor(IRelayExecutor _executor, uint256 _claimWindow) {
    IRollup rollup = _executor.ROLLUP();
    AZTEC = rollup.getFeeAsset();
    INBOX = rollup.getInbox();
    OUTBOX = rollup.getOutbox();
    VERSION = rollup.getVersion();
    EXECUTOR = _executor;
    CLAIM_WINDOW = _claimWindow;
    DEPLOYER = msg.sender;
  }

  function initialize(bytes32 _ledger) external {
    require(msg.sender == DEPLOYER, NotDeployer());
    require(ledger == bytes32(0), AlreadyInitialized());
    ledger = _ledger;
  }

  function deposit(bytes32 _app, uint256 _amount) external {
    AZTEC.safeTransferFrom(msg.sender, address(this), _amount);
    _credit(_app, _amount);
  }

  function claim(address _relayer, ClaimItem[] calldata _items) external returns (uint256 total) {
    for (uint256 i = 0; i < _items.length; i++) {
      RelayRequest calldata request = _items[i].request;
      ReceiptWitness calldata receipt = _items[i].receipt;
      bytes32 id = RelayLib.requestId(request);
      _consume(id, _items[i].outbox);

      require(receipt.gasLimit >= request.gas, GasLimitTooLow(i));
      bytes32 leaf = RelayLib.receiptLeaf(id, request.target, request.calldataHash, receipt.gasLimit, receipt.gasUsed);
      require(RelayLib.verify(leaf, receipt.leafIndex, receipt.path, receipt.receiptsRoot), ReceiptNotFound(i));
      uint256 batch = EXECUTOR.batches(RelayLib.batchKey(_relayer, receipt.receiptsRoot));
      require(batch != 0, ReceiptNotFound(i));
      total += _settle(i, id, _relayer, request, receipt.gasUsed, batch);
    }
    AZTEC.safeTransfer(_relayer, total);
  }

  function executeAndClaim(ExecuteAndClaimItem[] calldata _items) external returns (uint256 total) {
    RelayCall[] memory calls = new RelayCall[](_items.length);
    for (uint256 i = 0; i < _items.length; i++) {
      RelayRequest calldata request = _items[i].request;
      require(Hash.sha256ToField(_items[i].prefix) == request.calldataHash, CalldataMismatch(i));
      bytes32 id = RelayLib.requestId(request);
      _consume(id, _items[i].outbox);
      calls[i] = RelayCall(id, request.target, _items[i].prefix, _items[i].suffix, request.gas);
    }

    (bytes32 root, uint256[] memory gasUsed) = EXECUTOR.executeBatch(calls);
    uint256 batch = EXECUTOR.batches(RelayLib.batchKey(address(this), root));
    for (uint256 i = 0; i < _items.length; i++) {
      total += _settle(i, calls[i].requestId, msg.sender, _items[i].request, gasUsed[i], batch);
    }
    AZTEC.safeTransfer(msg.sender, total);
  }

  function refund(RelayRequest calldata _request, OutboxWitness calldata _witness) external {
    require(block.timestamp > uint256(_request.deadline) + CLAIM_WINDOW, RefundTooEarly());
    bytes32 id = RelayLib.requestId(_request);
    _consume(id, _witness);
    uint256 amount = RelayLib.maxGasPayment(_request) + _request.tip;
    remainders[_request.app] += amount;
    emit Refunded(id, amount);
  }

  function pushRemainder(bytes32 _app) external {
    uint256 amount = remainders[_app];
    require(amount > 0, NothingToPush());
    remainders[_app] = 0;
    _credit(_app, amount);
  }

  function _settle(
    uint256 _index,
    bytes32 _requestId,
    address _relayer,
    RelayRequest calldata _request,
    uint256 _gasUsed,
    uint256 _batch
  ) internal returns (uint256 payment) {
    (uint256 time, uint256 baseFee, uint256 ethPerFeeAsset) = RelayLib.unpackBatch(_batch);
    require(time <= _request.deadline, ReceiptAfterDeadline(_index, time));
    uint256 gasPayment = RelayLib.gasPayment(_request, _gasUsed, baseFee, ethPerFeeAsset);
    remainders[_request.app] += RelayLib.maxGasPayment(_request) - gasPayment;
    payment = gasPayment + _request.tip;
    emit Claimed(_requestId, _relayer, payment);
  }

  function _consume(bytes32 _requestId, OutboxWitness calldata _witness) internal {
    OUTBOX.consume(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor(ledger, VERSION),
        recipient: DataStructures.L1Actor(address(this), block.chainid),
        content: _requestId
      }),
      _witness.epoch,
      _witness.numCheckpointsInEpoch,
      _witness.leafIndex,
      _witness.path
    );
  }

  function _credit(bytes32 _app, uint256 _amount) internal {
    require(ledger != bytes32(0), NotInitialized());
    (bytes32 messageHash, uint256 messageIndex) = INBOX.sendL2Message(
      DataStructures.L2Actor(ledger, VERSION), RelayLib.creditContent(_app, _amount), ZERO_SECRET_HASH
    );
    emit Credited(_app, _amount, messageHash, messageIndex);
  }
}
