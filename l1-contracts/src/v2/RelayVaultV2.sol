// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {RelayLib, RelayRequest} from "@core/RelayLib.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {RelayExecutorV2} from "@v2/RelayExecutorV2.sol";
import {RelayLibV2} from "@v2/RelayLibV2.sol";

contract RelayVaultV2 {
  using SafeERC20 for IERC20;

  bytes32 internal constant ZERO_SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;
  uint256 internal constant ITEM = 81;
  uint256 internal constant BATCH_HEADER = 34;
  uint256 public constant MAX_SETTLE_FEE_BPS = 1000;

  struct Group {
    uint64 epoch;
    uint16 numCheckpoints;
    bytes batches;
    bytes outboxNodes;
    bytes outboxOrder;
  }

  struct Entries {
    bytes32[] ids;
    uint256[] seqs;
    uint256[] leafIds;
    uint256 k;
  }

  IRollup public immutable ROLLUP;
  IERC20 public immutable AZTEC;
  IInbox public immutable INBOX;
  IOutbox public immutable OUTBOX;
  RelayExecutorV2 public immutable EXECUTOR;
  uint256 public immutable VERSION;
  uint256 public immutable SETTLE_WINDOW;
  uint256 public immutable SETTLE_FEE_BPS;
  bytes32 public immutable LEDGER;

  mapping(bytes32 app => uint256 amount) public remainders;
  mapping(address payee => uint256 amount) public balances;
  mapping(uint256 word => uint256 bits) internal spent;

  event Credited(bytes32 indexed app, uint256 amount, bytes32 messageHash, uint256 messageIndex);
  event Settled(address indexed settler, uint256 requests, uint256 fees);
  event Withdrawn(address indexed payee, address indexed to, uint256 amount);
  event Refunded(bytes32 indexed requestId, uint256 seq, uint256 amount);

  error UnknownBatch(uint256 group);
  error UnknownEpochRoot(uint256 group);
  error OutboxProof(uint256 group);
  error BadItems(uint256 group);
  error AlreadySpent(uint256 seq);
  error RefundTooEarly();
  error NothingToPush();
  error ZeroAddress();
  error BadGroup(uint256 group);
  error FailedCall(uint256 group, uint256 item);
  error SettleClosed(uint256 group);
  error InsufficientBalance(uint256 amount, uint256 balance);
  error RootAgeTooShort(uint256 minRootAge, uint256 settleWindow);
  error FeeTooHigh(uint256 bps);
  error SelfSettled(uint256 group);

  constructor(RelayExecutorV2 executor, bytes32 ledger, uint256 settleWindow, uint256 settleFeeBps) {
    require(executor.MIN_ROOT_AGE() >= settleWindow, RootAgeTooShort(executor.MIN_ROOT_AGE(), settleWindow));
    require(settleFeeBps <= MAX_SETTLE_FEE_BPS, FeeTooHigh(settleFeeBps));
    IRollup rollup = executor.ROLLUP();
    ROLLUP = rollup;
    AZTEC = IERC20(address(rollup.getFeeAsset()));
    INBOX = rollup.getInbox();
    OUTBOX = rollup.getOutbox();
    VERSION = rollup.getVersion();
    EXECUTOR = executor;
    SETTLE_WINDOW = settleWindow;
    SETTLE_FEE_BPS = settleFeeBps;
    LEDGER = ledger;
  }

  function deposit(bytes32 app, uint256 amount) external {
    AZTEC.safeTransferFrom(msg.sender, address(this), amount);
    _credit(app, amount);
  }

  function pushRemainder(bytes32 app) external {
    uint256 amount = remainders[app];
    require(amount > 0, NothingToPush());
    remainders[app] = 0;
    _credit(app, amount);
  }

  function isSpent(uint256 seq) external view returns (bool) {
    return spent[seq >> 7] & (uint256(3) << ((seq & 127) * 2)) != 0;
  }

  function isRefunded(uint256 seq) external view returns (bool) {
    return spent[seq >> 7] & (uint256(2) << ((seq & 127) * 2)) != 0;
  }

  function settle(bytes32[] calldata apps, Group[] calldata groups) external returns (uint256 fees) {
    uint256[] memory addRemainder = new uint256[](apps.length);
    uint256 count;
    for (uint256 gi = 0; gi < groups.length; gi++) {
      (uint256 fee, uint256 n) = _group(groups[gi], gi, apps, addRemainder);
      fees += fee;
      count += n;
    }
    for (uint256 a = 0; a < apps.length; a++) {
      if (addRemainder[a] > 0) remainders[apps[a]] += addRemainder[a];
    }
    if (fees > 0) balances[msg.sender] += fees;
    emit Settled(msg.sender, count, fees);
  }

  function withdraw(uint256 amount, address to) external {
    require(to != address(0), ZeroAddress());
    uint256 balance = balances[msg.sender];
    require(amount <= balance, InsufficientBalance(amount, balance));
    balances[msg.sender] = balance - amount;
    emit Withdrawn(msg.sender, to, amount);
    AZTEC.safeTransfer(to, amount);
  }

  function refund(
    RelayRequest calldata request,
    uint256 seq,
    uint64 epoch,
    uint256 numCheckpoints,
    uint256 leafIndex,
    bytes32[] calldata path
  ) external {
    require(block.timestamp > RelayLib.lastDeadline(request) + SETTLE_WINDOW, RefundTooEarly());
    bytes32 id = RelayLib.requestId(request);
    bytes32 epochRoot = OUTBOX.getRootData(Epoch.wrap(epoch), numCheckpoints);
    require(epochRoot != bytes32(0), UnknownEpochRoot(0));
    bytes32 h = RelayLibV2.messageHash(LEDGER, VERSION, address(this), RelayLibV2.messageContent(id, seq));
    require(RelayLibV2.shaRoot(h, leafIndex, path) == epochRoot, OutboxProof(0));
    require(_trySpend(seq, 2), AlreadySpent(seq));
    uint256 amount = RelayLib.maxGasPayment(request) + request.relayTip + request.latencyTip;
    remainders[request.app] += amount;
    emit Refunded(id, seq, amount);
  }

  function _group(Group calldata g, uint256 gi, bytes32[] calldata apps, uint256[] memory addRemainder)
    internal
    returns (uint256 fees, uint256 n)
  {
    bytes calldata b = g.batches;
    for (uint256 at = 0; at < b.length;) {
      require(at + BATCH_HEADER <= b.length, BadItems(gi));
      uint256 count = uint16(bytes2(b[at + 31:at + 33]));
      n += count;
      at += BATCH_HEADER + count * ITEM + uint8(b[at + 33]) * 32;
    }
    require(n > 0 && g.outboxOrder.length == n * 2, BadItems(gi));
    Entries memory e = Entries(new bytes32[](n), new uint256[](n), new uint256[](n), 0);
    for (uint256 at = 0; at < b.length;) {
      uint256 fee;
      (at, fee) = _batch(b, at, gi, apps, addRemainder, e);
      fees += fee;
    }
    require(e.k == n, BadItems(gi));
    _outbox(g, e, gi);
  }

  function _batch(
    bytes calldata b,
    uint256 at,
    uint256 gi,
    bytes32[] calldata apps,
    uint256[] memory addRemainder,
    Entries memory e
  ) internal returns (uint256 next, uint256 fees) {
    address payee = address(bytes20(b[at:at + 20]));
    uint256 depth = uint8(b[at + 22]);
    uint256 executedAt = uint64(bytes8(b[at + 23:at + 31]));
    uint256 count = uint16(bytes2(b[at + 31:at + 33]));
    require(depth <= 16 && count > 0, BadGroup(gi));
    require(block.timestamp <= executedAt + SETTLE_WINDOW, SettleClosed(gi));
    uint256 itemsAt = at + BATCH_HEADER;
    next = itemsAt + count * ITEM + uint8(b[at + 33]) * 32;
    require(next <= b.length, BadItems(gi));
    uint256[] memory rg = new uint256[](count);
    bytes32[] memory rh = new bytes32[](count);
    uint256 net;
    for (uint256 i = 0; i < count; i++) {
      bytes calldata it = b[itemsAt + i * ITEM:itemsAt + (i + 1) * ITEM];
      require(it[69] == bytes1(uint8(1)), FailedCall(gi, e.k));
      uint256 appIndex = uint8(it[32]);
      uint256 owed = uint96(bytes12(it[33:45]));
      uint256 remainder = uint96(bytes12(it[45:57]));
      uint256 tip = uint96(bytes12(it[57:69]));
      rg[i] = (uint256(1) << depth) + uint16(bytes2(it[70:72]));
      rh[i] = RelayLibV2.leaf(bytes32(it[0:32]), apps[appIndex], payee, owed, remainder, 1, tip);
      uint256 seq = uint40(bytes5(it[76:81]));
      if (_trySpend(seq, 1)) {
        uint256 fee = tip * SETTLE_FEE_BPS / 10_000;
        fees += fee;
        net += owed - fee;
        addRemainder[appIndex] += remainder;
      }
      e.ids[e.k] = bytes32(it[0:32]);
      e.seqs[e.k] = seq;
      e.leafIds[e.k] = uint32(bytes4(it[72:76]));
      e.k++;
    }
    bytes32 root = RelayLibV2.multiRoot(rg, rh, b[itemsAt + count * ITEM:next], false);
    uint256 commit = uint256(EXECUTOR.roots(payee, uint16(bytes2(b[at + 20:at + 22]))));
    require(commit & ~RelayLibV2.SELF_SETTLED == uint256(RelayLibV2.batchCommit(root, executedAt)), UnknownBatch(gi));
    require(commit & RelayLibV2.SELF_SETTLED == 0 || msg.sender == payee, SelfSettled(gi));
    if (net > 0) balances[payee] += net;
  }

  function _outbox(Group calldata g, Entries memory e, uint256 gi) internal view {
    uint256 n = e.ids.length;
    bytes32 epochRoot = OUTBOX.getRootData(Epoch.wrap(g.epoch), g.numCheckpoints);
    require(epochRoot != bytes32(0), UnknownEpochRoot(gi));
    uint256[] memory og = new uint256[](n);
    bytes32[] memory oh = new bytes32[](n);
    for (uint256 i = 0; i < n; i++) {
      uint256 j = uint16(bytes2(g.outboxOrder[i * 2:i * 2 + 2]));
      og[i] = e.leafIds[j];
      oh[i] = RelayLibV2.messageHash(LEDGER, VERSION, address(this), RelayLibV2.messageContent(e.ids[j], e.seqs[j]));
    }
    if (RelayLibV2.multiRoot(og, oh, g.outboxNodes, true) != epochRoot) revert OutboxProof(gi);
  }

  function _trySpend(uint256 seq, uint256 mark) internal returns (bool) {
    uint256 shift = (seq & 127) * 2;
    uint256 bits = spent[seq >> 7];
    if (bits & (uint256(3) << shift) != 0) return false;
    spent[seq >> 7] = bits | (mark << shift);
    return true;
  }

  function _credit(bytes32 app, uint256 amount) internal {
    (bytes32 messageHash, uint256 messageIndex) = INBOX.sendL2Message(
      DataStructures.L2Actor(LEDGER, VERSION), RelayLib.creditContent(app, amount), ZERO_SECRET_HASH
    );
    emit Credited(app, amount, messageHash, messageIndex);
  }
}
