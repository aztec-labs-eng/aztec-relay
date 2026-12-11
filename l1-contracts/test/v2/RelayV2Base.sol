// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";
import {RelayExecutorV2} from "@v2/RelayExecutorV2.sol";
import {RelayLibV2} from "@v2/RelayLibV2.sol";
import {RelayVaultV2} from "@v2/RelayVaultV2.sol";
import {Test} from "forge-std/Test.sol";

contract MultiproofHarness {
  function root(uint256[] memory gs, bytes32[] memory hs, bytes32[] calldata nodes, bool sha)
    external
    view
    returns (bytes32)
  {
    return this.rootPacked(gs, hs, abi.encodePacked(nodes), sha);
  }

  function rootPacked(uint256[] memory gs, bytes32[] memory hs, bytes calldata nodes, bool sha)
    external
    view
    returns (bytes32)
  {
    return RelayLibV2.multiRoot(gs, hs, nodes, sha);
  }

  function lastDeadline(RelayRequest calldata request) external pure returns (uint256) {
    return RelayLib.lastDeadline(request);
  }

  function single(bytes32 leafHash, uint256 index, bytes32[] calldata path) external view returns (bytes32) {
    return RelayLibV2.shaRoot(leafHash, index, path);
  }
}

contract StubRollupV2 {
  address public immutable FEE;
  address public immutable INBOX;
  address public immutable OUTBOX;

  constructor(address fee, address inbox, address outbox) {
    FEE = fee;
    INBOX = inbox;
    OUTBOX = outbox;
  }

  function getFeeAsset() external view returns (address) {
    return FEE;
  }

  function getInbox() external view returns (address) {
    return INBOX;
  }

  function getOutbox() external view returns (address) {
    return OUTBOX;
  }

  function getVersion() external pure returns (uint256) {
    return 1;
  }

  function getEthPerFeeAsset() external pure returns (uint256) {
    return 1e12;
  }
}

contract RecordingInbox {
  bytes32[] public contents;

  function sendL2Message(DataStructures.L2Actor memory, bytes32 content, bytes32) external returns (bytes32, uint256) {
    contents.push(content);
    return (keccak256(abi.encode(content, contents.length)), contents.length - 1);
  }

  function count() external view returns (uint256) {
    return contents.length;
  }
}

contract Sink {
  error Failed();

  mapping(uint256 tag => uint256 runs) public runs;

  function run(uint256 tag) external {
    runs[tag]++;
  }

  function fail(uint256) external pure {
    revert Failed();
  }
}

contract OperatorPayee {
  error NotOperator();
  error NotExecutor();

  RelayExecutorV2 public immutable EXECUTOR;
  RelayVaultV2 public immutable VAULT;
  address public immutable OPERATOR;

  constructor(RelayExecutorV2 executor, RelayVaultV2 vault, address operator) {
    EXECUTOR = executor;
    VAULT = vault;
    OPERATOR = operator;
  }

  modifier onlyOperator() {
    require(msg.sender == OPERATOR, NotOperator());
    _;
  }

  function executeBatch(RelayCall[] calldata calls)
    external
    onlyOperator
    returns (bytes32, uint256, RelayExecutorV2.Outcome[] memory)
  {
    return EXECUTOR.executeBatch(calls);
  }

  function executeCompact(bytes calldata data) external onlyOperator returns (bytes32, uint256, bytes memory) {
    return EXECUTOR.executeCompact(data);
  }

  function forward(address target, bytes calldata data) external {
    require(msg.sender == address(EXECUTOR), NotExecutor());
    (bool ok, bytes memory ret) = target.call(data);
    if (!ok) {
      assembly ("memory-safe") {
        revert(add(ret, 32), mload(ret))
      }
    }
  }

  function withdraw(uint256 amount, address to) external onlyOperator {
    VAULT.withdraw(amount, to);
  }

  function grow(uint256 size) external onlyOperator {
    EXECUTOR.grow(size);
  }

  function settleOnlyBySelf() external onlyOperator {
    EXECUTOR.settleOnlyBySelf();
  }

  function settle(bytes32[] calldata apps, RelayVaultV2.Group[] calldata groups)
    external
    onlyOperator
    returns (uint256)
  {
    return VAULT.settle(apps, groups);
  }
}

abstract contract RelayV2Base is Test {
  bytes32 internal constant LEDGER_V2 = bytes32(uint256(0x1ed6e2));
  uint64 internal constant EPOCH = 77;
  uint16 internal constant CHECKPOINTS = 3;
  bytes32 internal constant APP = bytes32(uint256(0xa11));
  uint256 internal constant AZTEC_PER_GAS = 2 gwei;
  uint256 internal constant RELAY_TIP = 0.01 ether;
  uint256 internal constant CALL_GAS = 250_000;

  TestERC20 internal aztec;
  RecordingInbox internal inbox;
  address internal outbox;
  StubRollupV2 internal rollup;
  RelayExecutorV2 internal executorV2;
  RelayVaultV2 internal vaultV2;
  OperatorPayee internal payee;
  Sink internal sink;
  MultiproofHarness internal mp;
  address internal operator = makeAddr("operator");
  mapping(bytes32 id => uint256 seq) internal seqOf;
  address internal payeeOverride;
  uint256 internal nextSeq = 5000;

  struct Run {
    RelayCall[] calls;
    bytes32 root;
    uint256 position;
    RelayExecutorV2.Outcome[] out;
    uint256 executedAt;
  }

  struct Tree {
    uint256 depth;
    bytes32[] nodes;
  }

  function setUp() public virtual {
    vm.warp(1_800_000_000);
    vm.fee(1 gwei);
    aztec = new TestERC20("Aztec", "AZTEC", address(this));
    inbox = new RecordingInbox();
    outbox = makeAddr("outbox");
    vm.etch(outbox, hex"00");
    rollup = new StubRollupV2(address(aztec), address(inbox), outbox);
    executorV2 = new RelayExecutorV2(IRollup(address(rollup)), 1 days + 1 hours);
    vaultV2 = new RelayVaultV2(executorV2, LEDGER_V2, 1 days, 200);
    aztec.mint(address(vaultV2), 1_000_000 ether);
    payee = new OperatorPayee(executorV2, vaultV2, operator);
    executorV2.prime(address(payee), 0, 1024);
    sink = new Sink();
    mp = new MultiproofHarness();
  }

  function _request(address target, bytes4 selector, bytes memory args, uint256 salt)
    internal
    view
    returns (RelayRequest memory q)
  {
    q.app = APP;
    q.target = target;
    q.selector = uint32(selector);
    q.argsHash = Hash.sha256ToField(args);
    q.gasLimit = uint64(CALL_GAS);
    q.maxAztecPerGas = uint128(AZTEC_PER_GAS);
    q.relayTip = uint128(RELAY_TIP);
    q.deadline = uint64(block.timestamp + 1 hours);
    q.salt = bytes32(salt);
  }

  function _call(address target, bytes4 selector, bytes memory args, uint256 salt)
    internal
    view
    returns (RelayCall memory c)
  {
    c.request = _request(target, selector, args, salt);
    c.args = args;
  }

  function _calls(uint256 n, uint256 batch) internal view returns (RelayCall[] memory calls) {
    calls = new RelayCall[](n);
    for (uint256 i = 0; i < n; i++) {
      calls[i] = _call(address(sink), Sink.run.selector, abi.encode(batch * 1000 + i), batch * 1000 + i);
    }
  }

  function _execV2(uint256 n, uint256 batch) internal returns (Run memory r) {
    r = _execCalls(_calls(n, batch));
  }

  function _execCalls(RelayCall[] memory calls) internal returns (Run memory r) {
    r.calls = calls;
    vm.prank(operator, operator);
    (r.root, r.position, r.out) = payee.executeBatch(calls);
    r.executedAt = vm.getBlockTimestamp();
    _assignSeqs(r.out);
  }

  function _execV2Compact(uint256 n, uint256 batch) internal returns (Run memory r) {
    RelayCall[] memory calls = _calls(n, batch);
    vm.prank(operator, operator);
    (bytes32 root, uint256 position, bytes memory out) = payee.executeCompact(_compactOf(calls));
    r = _runOf(calls, abi.encode(root, position, out));
    r.executedAt = vm.getBlockTimestamp();
    _assignSeqs(r.out);
  }

  function _assignSeqs(RelayExecutorV2.Outcome[] memory out) internal virtual {
    for (uint256 i = 0; i < out.length; i++) {
      if (seqOf[out[i].id] == 0) seqOf[out[i].id] = nextSeq++;
    }
  }

  function _payeeV2() internal view virtual returns (address) {
    return payeeOverride == address(0) ? address(payee) : payeeOverride;
  }

  function _compactOf(RelayCall[] memory calls) internal view returns (bytes memory data) {
    data =
      abi.encodePacked(uint8(1), calls[0].request.app, uint8(1), calls[0].request.target, calls[0].request.selector);
    for (uint256 i = 0; i < calls.length; i++) {
      RelayRequest memory q = calls[i].request;
      data = bytes.concat(
        data,
        abi.encodePacked(
          uint8(0),
          uint8(0),
          uint32(q.gasLimit),
          uint64(q.maxAztecPerGas),
          uint96(q.relayTip),
          uint64(q.deadline),
          q.salt,
          uint16(calls[i].args.length),
          calls[i].args
        )
      );
    }
  }

  function _runOf(RelayCall[] memory calls, bytes memory ret) internal pure returns (Run memory r) {
    bytes memory packed;
    r.calls = calls;
    (r.root, r.position, packed) = abi.decode(ret, (bytes32, uint256, bytes));
    uint256 n = calls.length;
    r.out = new RelayExecutorV2.Outcome[](n);
    for (uint256 i = 0; i < n; i++) {
      RelayRequest memory q = calls[i].request;
      r.out[i].id = Hash.sha256ToField(abi.encode(q));
      r.out[i].app = q.app;
      uint256 at = i * 73;
      uint256 w0;
      uint256 w1;
      assembly {
        w0 := mload(add(add(packed, 32), add(at, 32)))
        w1 := mload(add(add(packed, 32), add(at, 37)))
      }
      r.out[i].gasUsed = w0 >> 224;
      r.out[i].status = uint8(w0 >> 216);
      r.out[i].success = r.out[i].status == 1;
      r.out[i].owed = uint96(w1 >> 160);
      r.out[i].remainder = uint96(uint256(bytes32(_slice32(packed, at + 49))) >> 160);
      r.out[i].tip = uint96(uint256(bytes32(_slice32(packed, at + 61))) >> 160);
    }
  }

  function _slice32(bytes memory b, uint256 at) internal pure returns (bytes32 w) {
    assembly {
      w := mload(add(add(b, 32), at))
    }
  }

  function _depthOf(uint256 n) internal pure returns (uint256 d) {
    while ((uint256(1) << d) < n) d++;
  }

  function _receiptTree(Run memory r) internal view returns (Tree memory t) {
    uint256 n = r.out.length;
    t.depth = _depthOf(n);
    uint256 width = uint256(1) << t.depth;
    t.nodes = new bytes32[](2 * width);
    for (uint256 i = 0; i < n; i++) {
      RelayExecutorV2.Outcome memory o = r.out[i];
      t.nodes[width + i] = _leafOf(o);
    }
    uint256 live = n;
    for (uint256 level = width; level > 1; level >>= 1) {
      uint256 up = (live + 1) / 2;
      for (uint256 i = 0; i < level / 2; i++) {
        if (i < up) {
          t.nodes[level / 2 + i] = keccak256(abi.encode(t.nodes[level + 2 * i], t.nodes[level + 2 * i + 1]));
        }
      }
      live = up;
    }
  }

  function _leafOf(RelayExecutorV2.Outcome memory o) internal view returns (bytes32) {
    return keccak256(bytes.concat(keccak256(abi.encode(o.id, o.app, _payeeV2(), o.owed, o.remainder, o.status, o.tip))));
  }

  function _msgHash(bytes32 id) internal view returns (bytes32) {
    require(seqOf[id] != 0, "no seq");
    bytes32 content = Hash.sha256ToField(abi.encode(id, seqOf[id]));
    return Hash.sha256ToField(abi.encodePacked(LEDGER_V2, uint256(1), address(vaultV2), block.chainid, content));
  }

  function _pairSha(bytes32 l, bytes32 r) internal pure returns (bytes32) {
    return Hash.sha256ToField(bytes.concat(l, r));
  }

  function _outboxTree(bytes32[] memory ids, uint256[] memory positions, uint256 depth)
    internal
    view
    returns (Tree memory t)
  {
    t.depth = depth;
    uint256 width = uint256(1) << depth;
    t.nodes = new bytes32[](2 * width);
    for (uint256 i = 0; i < width; i++) {
      t.nodes[width + i] = bytes32(uint256(keccak256(abi.encode("other message", i))) >> 8);
    }
    for (uint256 i = 0; i < ids.length; i++) {
      t.nodes[width + positions[i]] = _msgHash(ids[i]);
    }
    for (uint256 g = width - 1; g >= 1; g--) {
      t.nodes[g] = _pairSha(t.nodes[2 * g], t.nodes[2 * g + 1]);
    }
  }

  function _proofNodes(Tree memory t, uint256[] memory gs) internal pure returns (bytes32[] memory nodes) {
    uint256 n = gs.length;
    uint256[] memory pg = new uint256[](n * (t.depth + 2) + 4);
    uint256 head;
    uint256 tail;
    uint256 a;
    bytes32[] memory buf = new bytes32[](4 * n * (t.depth + 1) + 4);
    uint256 k;
    while (true) {
      uint256 g;
      if (a < n && (head == tail || gs[a] > pg[head])) {
        g = gs[a++];
      } else {
        g = pg[head++];
      }
      if (g == 1) break;
      uint256 s = g ^ 1;
      if (a < n && gs[a] == s) {
        a++;
      } else if (head < tail && pg[head] == s) {
        head++;
      } else {
        buf[k++] = t.nodes[s];
      }
      pg[tail++] = g >> 1;
    }
    nodes = new bytes32[](k);
    for (uint256 i = 0; i < k; i++) {
      nodes[i] = buf[i];
    }
  }

  function _positions(uint256 n, uint256 depth, uint256 seed) internal pure returns (uint256[] memory p) {
    uint256 width = uint256(1) << depth;
    p = new uint256[](n);
    bool[] memory used = new bool[](width);
    for (uint256 i = 0; i < n; i++) {
      uint256 x = uint256(keccak256(abi.encode(seed, i))) % width;
      while (used[x]) x = (x + 1) % width;
      used[x] = true;
      p[i] = x;
    }
  }

  struct ClaimArgs {
    address payee;
    bytes32[] apps;
    RelayVaultV2.Group[] groups;
  }

  function _claimArgs(Run memory r, uint256 outboxDepth, uint256 seed)
    internal
    returns (ClaimArgs memory c, uint256[] memory positions)
  {
    uint256 n = r.out.length;
    bytes32[] memory ids = new bytes32[](n);
    for (uint256 i = 0; i < n; i++) {
      ids[i] = r.out[i].id;
    }
    positions = _positions(n, outboxDepth, seed);
    Tree memory ot = _outboxTree(ids, positions, outboxDepth);
    _mockEpochRoot(ot.nodes[1]);
    c = _claimIn(r, ot, positions);
  }

  function _mockEpochRoot(bytes32 epochRoot) internal {
    vm.mockCall(
      outbox,
      abi.encodeWithSelector(IOutbox.getRootData.selector, Epoch.wrap(EPOCH), uint256(CHECKPOINTS)),
      abi.encode(epochRoot)
    );
  }

  function _claimIn(Run memory r, Tree memory ot, uint256[] memory positions)
    internal
    view
    returns (ClaimArgs memory c)
  {
    Run[] memory rs = new Run[](1);
    rs[0] = r;
    uint256[][] memory ps = new uint256[][](1);
    ps[0] = positions;
    c = _claimRuns(rs, ot, ps, EPOCH);
  }

  function _claimRuns(Run[] memory rs, Tree memory ot, uint256[][] memory ps, uint64 epoch)
    internal
    view
    returns (ClaimArgs memory c)
  {
    uint256 total;
    for (uint256 b = 0; b < rs.length; b++) {
      total += rs[b].out.length;
    }
    c.payee = _payeeV2();
    c.apps = new bytes32[](1);
    c.apps[0] = rs[0].out[0].app;
    c.groups = new RelayVaultV2.Group[](1);
    RelayVaultV2.Group memory g = c.groups[0];
    g.epoch = epoch;
    g.numCheckpoints = CHECKPOINTS;
    uint256[] memory flat = new uint256[](total);
    uint256 f;
    for (uint256 b = 0; b < rs.length; b++) {
      g.batches = bytes.concat(g.batches, _batchOf(rs[b], ot.depth, ps[b], flat, f));
      f += rs[b].out.length;
    }
    uint256[] memory order = new uint256[](total);
    for (uint256 i = 0; i < total; i++) {
      order[i] = i;
    }
    for (uint256 i = 1; i < total; i++) {
      for (uint256 j = i; j > 0 && flat[order[j]] > flat[order[j - 1]]; j--) {
        (order[j], order[j - 1]) = (order[j - 1], order[j]);
      }
    }
    uint256[] memory og = new uint256[](total);
    for (uint256 i = 0; i < total; i++) {
      g.outboxOrder = bytes.concat(g.outboxOrder, abi.encodePacked(uint16(order[i])));
      og[i] = flat[order[i]];
    }
    g.outboxNodes = abi.encodePacked(_proofNodes(ot, og));
  }

  function _batchOf(Run memory r, uint256 outboxDepth, uint256[] memory p, uint256[] memory flat, uint256 f)
    internal
    view
    returns (bytes memory)
  {
    uint256 n = r.out.length;
    Tree memory rt = _receiptTree(r);
    bytes memory items;
    uint256[] memory rg = new uint256[](n);
    for (uint256 i = 0; i < n; i++) {
      uint256 idx = n - 1 - i;
      RelayExecutorV2.Outcome memory o = r.out[idx];
      flat[f + i] = (uint256(1) << outboxDepth) + p[idx];
      items = bytes.concat(
        items,
        abi.encodePacked(
          o.id,
          uint8(0),
          uint96(o.owed),
          uint96(o.remainder),
          uint96(o.tip),
          o.status,
          uint16(idx),
          uint32(flat[f + i]),
          uint40(seqOf[o.id])
        )
      );
      rg[i] = (uint256(1) << rt.depth) + idx;
    }
    return _batchBytes(
      _payeeV2(),
      r.position,
      rt.depth,
      r.executedAt == 0 ? vm.getBlockTimestamp() : r.executedAt,
      items,
      _proofNodes(rt, rg)
    );
  }

  function _batchBytes(
    address batchPayee,
    uint256 position,
    uint256 depth,
    uint256 executedAt,
    bytes memory items,
    bytes32[] memory receiptNodes
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      batchPayee,
      uint16(position),
      uint8(depth),
      uint64(executedAt),
      uint16(items.length / 81),
      uint8(receiptNodes.length),
      items,
      abi.encodePacked(receiptNodes)
    );
  }

  function _claimData(ClaimArgs memory c) internal pure returns (bytes memory) {
    return abi.encodeCall(RelayVaultV2.settle, (c.apps, c.groups));
  }

  function _claimAs(address, bytes32[] memory apps, RelayVaultV2.Group[] memory groups) internal returns (uint256) {
    return vaultV2.settle(apps, groups);
  }
}
