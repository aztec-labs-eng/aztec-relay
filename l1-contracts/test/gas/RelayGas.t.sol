// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, PublicInputArgs, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {ProofTimestamper} from "@core/ProofTimestamper.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {
  Claim,
  LatencyTipClaim,
  OutboxWitness,
  ReceiptWitness,
  RelayCall,
  RelayLib,
  RelayRequest
} from "@core/RelayLib.sol";
import {IProofTimestamper} from "@core/interfaces/IProofTimestamper.sol";
import {IRelayVault} from "@core/interfaces/IRelayVault.sol";
import {RelayVault} from "@core/RelayVault.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test, Vm, console} from "forge-std/Test.sol";
import {ExitTarget, MockRollup, MockToken, OutTree, SweepTarget} from "./GasMocks.sol";

contract RelayGasTest is Test {
  uint256 internal constant VERSION = 7;
  uint256 internal constant PATH = 10;
  bytes32 internal constant LEDGER = 0x0018aca66bb33ee084ed2c272a67a4536554c5219f5bc2282b5d4fd7bb3d4b66;
  bytes32 internal constant APP = 0x002b4f8c1e1d3a5f6c7b8a9e0d1c2b3a4f5e6d7c8b9a0f1e2d3c4b5a69788796;
  bytes32 internal constant BRIDGE = 0x00117c2e1f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c;
  uint256 internal constant ETH_PER_FEE_ASSET = 3_141_592_653_589;
  uint256 internal constant MAX_AZTEC_PER_GAS = 7_000_000_000_000;
  uint128 internal constant RELAY_TIP = 2_500_000_000_000_000_000;
  uint128 internal constant LATENCY_TIP = 150_000_000_000_000_000_000;

  MockToken internal token;
  MockToken internal underlying;
  MockRollup internal rollup;
  Outbox internal outbox;
  Inbox internal inbox;
  RelayExecutor internal executor;
  ProofTimestamper internal timestamper;
  RelayVault internal vault;
  SweepTarget internal sweeper;
  ExitTarget internal exiter;
  address internal relayer = makeAddr("relayer");
  uint256 internal checkpoint;
  uint256 internal epoch;
  uint256 internal nonce;

  uint256 internal lastProofEnd;

  function setUp() public {
    vm.warp(1_800_000_000);
    vm.fee(3 gwei);
    token = new MockToken();
    underlying = new MockToken();
    rollup = new MockRollup(IERC20(address(token)));
    outbox = new Outbox(address(rollup), VERSION);
    inbox = new Inbox(address(rollup), IERC20(address(token)), VERSION, 512);
    rollup.setMessageBoxes(address(inbox), IOutbox(address(outbox)));
    executor = new RelayExecutor(IRollup(address(rollup)));
    timestamper = new ProofTimestamper(IRollup(address(rollup)));
    vault = new RelayVault(executor, timestamper, LEDGER, 1 days);
    sweeper = new SweepTarget();
    exiter = new ExitTarget(IOutbox(address(outbox)), IERC20(address(underlying)), BRIDGE, VERSION);
    token.mint(address(vault), 1e30);
    token.mint(relayer, 1);
    underlying.mint(address(exiter), 1e30);
    epoch = 100;
    checkpoint = epoch * 32;
    rollup.propose(checkpoint, epoch - 1, ETH_PER_FEE_ASSET);
    _prewarm();
    _describe("warmup", "The first sweep after setup. It writes cold storage, so it costs more than later sweeps.");
    _sweeps(1, true, "warmup");
  }

  function test_gas() public {
    _describe("sweep x1", "One request without a precondition, executed, then claimed after its epoch is proven.");
    _sweeps(1, true, "sweep x1");
    _describe(
      "sweep x10 batched", "Ten requests without a precondition, executed in one transaction and claimed in one."
    );
    _sweeps(10, true, "sweep x10 batched");
    _describe(
      "sweep x10 one per tx", "Ten requests without a precondition, executed one per transaction and claimed in one."
    );
    _sweeps(10, false, "sweep x10 one per tx");
    _describe(
      "exit x1", "One token exit whose precondition is its outbox message, executed and claimed in one transaction."
    );
    _exits(1, 0, "exit x1");
    _describe("exit x10", "Ten token exits, executed and claimed in one transaction.");
    _exits(10, 0, "exit x10");
    _describe("exit+tip x1", "One token exit with a latency tip, proven through the timestamper, then its tip claimed.");
    _exits(1, LATENCY_TIP, "exit+tip x1");
    _describe(
      "exit+tip x10", "Ten token exits with latency tips, proven through the timestamper, then their tips claimed."
    );
    _exits(10, LATENCY_TIP, "exit+tip x10");
    _describe(
      "proof", "An epoch root proof of 8 checkpoints, submitted to the rollup directly and through the timestamper."
    );
    _proofOverhead(8);
    _describe("deposit", "A deposit of fee asset into an app's balance in the vault.");
    _deposit();
  }

  function test_aClaimNeedsTheLatestReceiptOfItsSlot() public {
    RelayCall[] memory calls = new RelayCall[](2);
    ReceiptWitness[] memory receipts = new ReceiptWitness[](2);
    bytes32[] memory messages = new bytes32[](2);
    for (uint256 i = 0; i < 2; i++) {
      calls[i] = _sweepCall();
      RelayCall[] memory one = new RelayCall[](1);
      one[0] = calls[i];
      (uint256[] memory gasUsed, uint256 batch,) = _executeBatch(one, 5);
      receipts[i] = ReceiptWitness(5, batch, gasUsed[0], 0, new bytes32[](0));
      messages[i] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(calls[i].request));
    }
    uint256[] memory at = _spread(2);
    bytes32[][] memory paths = _prove(messages, at, 32);
    Claim[] memory claims = new Claim[](1);
    for (uint256 i = 0; i < 2; i++) {
      claims[0] = Claim(calls[i].request, OutboxWitness(Epoch.wrap(epoch), 32, at[i], paths[i]), receipts[i]);
      if (i == 0) {
        vm.expectRevert(abi.encodeWithSelector(IRelayVault.ReceiptNotFound.selector, 0));
      }
      vm.prank(relayer);
      vault.claim(claims);
    }
  }

  function test_aLatencyTipNeedsTheProofOfItsCheckpoint() public {
    RelayRequest memory request = _sweepCall().request;
    request.latencyTip = LATENCY_TIP;
    request.latencyDeadline = uint64(block.timestamp + 3600);
    bytes32[] memory messages = new bytes32[](1);
    messages[0] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(request));
    uint256[] memory at = new uint256[](1);
    at[0] = 3 * 32 + 5;
    bytes32[][] memory paths = _proveThroughTimestamper(messages, at, 8);
    LatencyTipClaim[] memory tips = new LatencyTipClaim[](1);
    tips[0] = LatencyTipClaim(request, OutboxWitness(Epoch.wrap(epoch), 8, at[0], paths[0]), lastProofEnd + 1);
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.NotProvenInTime.selector, 0));
    vm.prank(relayer);
    vault.claimLatencyTips(tips);

    assertEq(timestamper.firstProof(lastProofEnd - 4), lastProofEnd);
    tips[0].proofEnd = lastProofEnd;
    vm.prank(relayer);
    assertEq(vault.claimLatencyTips(tips), LATENCY_TIP);
  }

  function test_aLatencyTipNeedsAProofByItsDeadline() public {
    RelayRequest memory request = _sweepCall().request;
    request.latencyTip = LATENCY_TIP;
    request.latencyDeadline = uint64(block.timestamp - 1);
    bytes32[] memory messages = new bytes32[](1);
    messages[0] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(request));
    uint256[] memory at = new uint256[](1);
    at[0] = 5;
    bytes32[][] memory paths = _proveThroughTimestamper(messages, at, 8);
    LatencyTipClaim[] memory tips = new LatencyTipClaim[](1);
    tips[0] = LatencyTipClaim(request, OutboxWitness(Epoch.wrap(epoch), 8, at[0], paths[0]), lastProofEnd);
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.NotProvenInTime.selector, 0));
    vm.prank(relayer);
    vault.claimLatencyTips(tips);
  }

  function test_firstProofIgnoresAProofSentToTheRollup() public {
    uint256 first = checkpoint + 1;
    _prove(new bytes32[](0), new uint256[](0), 8);
    vm.expectRevert(abi.encodeWithSelector(IProofTimestamper.NoProof.selector, first));
    timestamper.firstProof(first);
  }

  function _sweeps(uint256 _n, bool _batched, string memory _name) internal {
    RelayCall[] memory calls = new RelayCall[](_n);
    for (uint256 i = 0; i < _n; i++) {
      calls[i] = _sweepCall();
    }
    (ReceiptWitness[] memory receipts, uint256 execGas, uint256 app) =
      _batched ? _executeTogether(calls) : _executeApart(calls);
    _log(_name, "execute", _n, execGas, app);
    uint256 claimGas = _claimSweeps(calls, receipts);
    _log(_name, "claim", _n, claimGas, 0);
    _log(_name, "TOTAL", _n, execGas + claimGas, app);
    _nextEpoch();
  }

  function _executeTogether(RelayCall[] memory _calls)
    internal
    returns (ReceiptWitness[] memory receipts, uint256 execGas, uint256 app)
  {
    uint256 n = _calls.length;
    (uint256[] memory gasUsed, uint256 batch, bytes32 root) = _executeBatch(_calls, 0);
    execGas = _measure();
    bytes32[] memory leaves = new bytes32[](n);
    for (uint256 i = 0; i < n; i++) {
      leaves[i] = RelayLib.receiptLeaf(this.requestId(_calls[i].request), gasUsed[i]);
      app += gasUsed[i];
    }
    bytes32[][] memory paths = _receiptPaths(leaves);
    receipts = new ReceiptWitness[](n);
    for (uint256 i = 0; i < n; i++) {
      receipts[i] = _receipt(0, root, batch, gasUsed[i], i, paths[i]);
    }
  }

  function _executeApart(RelayCall[] memory _calls)
    internal
    returns (ReceiptWitness[] memory receipts, uint256 execGas, uint256 app)
  {
    uint256 n = _calls.length;
    receipts = new ReceiptWitness[](n);
    for (uint256 i = 0; i < n; i++) {
      RelayCall[] memory one = new RelayCall[](1);
      one[0] = _calls[i];
      (uint256[] memory gasUsed, uint256 batch, bytes32 root) = _executeBatch(one, i);
      execGas += _measure();
      app += gasUsed[0];
      receipts[i] = _receipt(i, root, batch, gasUsed[0], 0, new bytes32[](0));
    }
  }

  function _claimSweeps(RelayCall[] memory _calls, ReceiptWitness[] memory _receipts) internal returns (uint256) {
    uint256 n = _calls.length;
    bytes32[] memory messages = new bytes32[](n);
    for (uint256 i = 0; i < n; i++) {
      messages[i] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(_calls[i].request));
    }
    uint256[] memory indices = _spread(n);
    bytes32[][] memory paths = _prove(messages, indices, 32);
    Claim[] memory claims = new Claim[](n);
    for (uint256 i = 0; i < n; i++) {
      claims[i].request = _calls[i].request;
      claims[i].outbox = OutboxWitness(Epoch.wrap(epoch), 32, indices[i], paths[i]);
      claims[i].receipt = _receipts[i];
    }
    vm.prank(relayer);
    vault.claim(claims);
    return _measure();
  }

  function _exits(uint256 _n, uint128 _latencyTip, string memory _name) internal {
    RelayCall[] memory calls = new RelayCall[](_n);
    bytes32[] memory messages = new bytes32[](2 * _n);
    uint256[] memory at = new uint256[](2 * _n);
    for (uint256 i = 0; i < _n; i++) {
      bytes32 exitMessage;
      (calls[i].request, calls[i].args, exitMessage) = _exitRequest(_latencyTip);
      messages[2 * i] = exitMessage;
      messages[2 * i + 1] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(calls[i].request));
      at[2 * i] = ((i * 37 + 51) % 128) * 2;
      at[2 * i + 1] = at[2 * i] + 1;
    }
    uint256 numCheckpoints = _latencyTip == 0 ? 32 : 8;
    bytes32[][] memory paths =
      _latencyTip == 0 ? _prove(messages, at, numCheckpoints) : _proveThroughTimestamper(messages, at, numCheckpoints);
    OutboxWitness[] memory witnesses = new OutboxWitness[](_n);
    for (uint256 i = 0; i < _n; i++) {
      calls[i].preconditionWitness = OutboxWitness(Epoch.wrap(epoch), numCheckpoints, at[2 * i], paths[2 * i]);
      witnesses[i] = OutboxWitness(Epoch.wrap(epoch), numCheckpoints, at[2 * i + 1], paths[2 * i + 1]);
    }
    vm.recordLogs();
    _executeAndClaim(calls, witnesses);
    uint256 total = _measure();
    uint256 app = _callGas(vm.getRecordedLogs());
    _log(_name, "executeAndClaim", _n, total, app);
    if (_latencyTip != 0) {
      total += _claimTips(calls, witnesses, _name);
    }
    _log(_name, "TOTAL", _n, total, app);
    _nextEpoch();
  }

  function _exitRequest(uint128 _latencyTip)
    internal
    returns (RelayRequest memory request, bytes memory args, bytes32 exitMessage)
  {
    address recipient = address(uint160(uint256(keccak256(abi.encode("recipient", nonce)))));
    uint256 amount = 1000e18;
    args = abi.encode(recipient, amount, false);
    request = _request(address(exiter), ExitTarget.withdraw.selector, args, 300_000, true);
    request.latencyTip = _latencyTip;
    request.latencyDeadline = _latencyTip == 0 ? 0 : uint64(block.timestamp + 3600);
    exitMessage = OutTree.messageHash(BRIDGE, VERSION, address(exiter), exiter.messageContent(recipient, amount));
  }

  function _claimTips(RelayCall[] memory _calls, OutboxWitness[] memory _witnesses, string memory _name)
    internal
    returns (uint256 gas)
  {
    LatencyTipClaim[] memory tips = new LatencyTipClaim[](_calls.length);
    for (uint256 i = 0; i < _calls.length; i++) {
      tips[i] = _tipClaim(_calls[i].request, _witnesses[i]);
    }
    vm.prank(relayer);
    vault.claimLatencyTips(tips);
    gas = _measure();
    _log(_name, "claimLatencyTips", _calls.length, gas, 0);
  }

  function _proofOverhead(uint256 _checkpoints) internal {
    uint256[2] memory gas;
    for (uint256 via = 0; via < 2; via++) {
      uint256 first = checkpoint + 1;
      for (uint256 i = 0; i < _checkpoints; i++) {
        rollup.propose(first + i, epoch, ETH_PER_FEE_ASSET);
      }
      SubmitEpochRootProofArgs memory args =
        _proofArgs(first, first + _checkpoints - 1, bytes32(uint256(keccak256(abi.encode("root", epoch))) >> 8), 0);
      if (via == 0) {
        rollup.submitEpochRootProof(args);
      } else {
        timestamper.submitEpochRootProof(args);
      }
      gas[via] = _measure();
      _nextEpoch();
    }
    _log("proof", "direct", 1, gas[0], 0);
    _log("proof", "through timestamper", 1, gas[1], 0);
    _log("proof", "timestamper overhead", 1, gas[1] - gas[0], 0);
  }

  function _deposit() internal {
    token.mint(relayer, 1e21);
    vm.prank(relayer);
    token.approve(address(vault), type(uint256).max);
    vm.prank(relayer);
    vault.deposit(APP, 1e21);
    _log("deposit", "deposit", 1, _measure(), 0);
  }

  function requestId(RelayRequest calldata _request) external pure returns (bytes32) {
    return RelayLib.requestId(_request);
  }

  function _sweepCall() internal returns (RelayCall memory call) {
    bytes memory args = abi.encode(keccak256(abi.encode("sweep", nonce)));
    call.request = _request(address(sweeper), SweepTarget.sweep.selector, args, 100_000, false);
    call.args = args;
  }

  function _request(address _target, bytes4 _selector, bytes memory _args, uint64 _gasLimit, bool _precondition)
    internal
    returns (RelayRequest memory request)
  {
    nonce++;
    request.app = APP;
    request.target = _target;
    request.selector = uint32(_selector);
    request.argsHash = Hash.sha256ToField(_args);
    request.hasPrecondition = _precondition;
    request.gasLimit = _gasLimit;
    request.maxAztecPerGas = uint128(MAX_AZTEC_PER_GAS);
    request.relayTip = RELAY_TIP;
    request.deadline = uint64(block.timestamp + 600);
    request.salt = bytes32(uint256(keccak256(abi.encode("salt", nonce))) >> 8);
  }

  function _spread(uint256 _n) internal pure returns (uint256[] memory at) {
    at = new uint256[](_n);
    for (uint256 i = 0; i < _n; i++) {
      at[i] = (i * 97 + 13) % (1 << PATH);
    }
  }

  function _tree(bytes32[] memory _messages, uint256[] memory _at)
    internal
    view
    returns (bytes32 root, bytes32[][] memory paths)
  {
    bytes32[] memory leaves = new bytes32[](1 << PATH);
    for (uint256 i = 0; i < leaves.length; i++) {
      leaves[i] = bytes32(uint256(keccak256(abi.encode("leaf", epoch, i))) >> 8);
    }
    for (uint256 i = 0; i < _messages.length; i++) {
      leaves[_at[i]] = _messages[i];
    }
    return OutTree.build(leaves, _at);
  }

  function _prove(bytes32[] memory _messages, uint256[] memory _at, uint256 _checkpoints)
    internal
    returns (bytes32[][] memory paths)
  {
    bytes32 root;
    (root, paths) = _tree(_messages, _at);
    uint256 first = checkpoint + 1;
    for (uint256 i = 0; i < _checkpoints; i++) {
      rollup.propose(first + i, epoch, ETH_PER_FEE_ASSET);
    }
    rollup.submitEpochRootProof(_proofArgs(first, first + _checkpoints - 1, root, 14_592));
    checkpoint = first + 31;
  }

  function _proveThroughTimestamper(bytes32[] memory _messages, uint256[] memory _at, uint256 _checkpoints)
    internal
    returns (bytes32[][] memory paths)
  {
    bytes32 root;
    (root, paths) = _tree(_messages, _at);
    uint256 first = checkpoint + 1;
    for (uint256 i = 0; i < _checkpoints; i++) {
      rollup.propose(first + i, epoch, ETH_PER_FEE_ASSET);
    }
    lastProofEnd = first + _checkpoints - 1;
    timestamper.submitEpochRootProof(_proofArgs(first, lastProofEnd, root, 14_592));
    checkpoint = first + 31;
  }

  function _proofArgs(uint256 _start, uint256 _end, bytes32 _outHash, uint256 _proofBytes)
    internal
    view
    returns (SubmitEpochRootProofArgs memory args)
  {
    args.start = _start;
    args.end = _end;
    args.args = PublicInputArgs({
      previousArchive: keccak256("a"),
      endArchive: keccak256("b"),
      outHash: _outHash,
      previousInboxRollingHash: keccak256("c"),
      endInboxRollingHash: keccak256("d"),
      proverId: relayer
    });
    args.headers = new ProposedHeader[](_end - _start + 1);
    bytes memory proof = new bytes(_proofBytes);
    for (uint256 i = 0; i < proof.length; i += 32) {
      bytes32 word = keccak256(abi.encode(i));
      assembly {
        mstore(add(add(proof, 0x20), i), word)
      }
    }
    args.proof = proof;
    args.blobInputs = new bytes(193);
  }

  function _receiptPaths(bytes32[] memory _leaves) internal pure returns (bytes32[][] memory paths) {
    uint256 n = _leaves.length;
    uint256 height = 0;
    while ((1 << height) < n) {
      height++;
    }
    paths = new bytes32[][](n);
    for (uint256 i = 0; i < n; i++) {
      paths[i] = new bytes32[](height);
    }
    bytes32[] memory level = _leaves;
    for (uint256 h = 0; h < height; h++) {
      for (uint256 i = 0; i < n; i++) {
        uint256 sibling = (i >> h) ^ 1;
        paths[i][h] = sibling < level.length ? level[sibling] : bytes32(0);
      }
      bytes32[] memory next = new bytes32[]((level.length + 1) / 2);
      for (uint256 i = 0; i < next.length; i++) {
        bytes32 right = 2 * i + 1 < level.length ? level[2 * i + 1] : bytes32(0);
        next[i] = keccak256(abi.encode(level[2 * i], right));
      }
      level = next;
    }
  }

  function _callGas(Vm.Log[] memory _logs) internal pure returns (uint256 total) {
    bytes32 topic = keccak256("CallExecuted(bytes32,uint256)");
    for (uint256 i = 0; i < _logs.length; i++) {
      if (_logs[i].topics[0] == topic) {
        total += abi.decode(_logs[i].data, (uint256));
      }
    }
  }

  function _nextEpoch() internal {
    epoch++;
    checkpoint = epoch * 32;
    vm.warp(vm.getBlockTimestamp() + 72 * 32);
  }

  function _measure() internal view returns (uint256) {
    Vm.Gas memory g = vm.lastCallGas();
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 cap = g.gasTotalUsed / 5;
    return g.gasTotalUsed - (refund < cap ? refund : cap);
  }

  function _log(string memory _scenario, string memory _step, uint256 _n, uint256 _gas, uint256 _app) internal pure {
    console.log(
      string.concat("GAS|", _scenario, "|", _step, "|", vm.toString(_n), "|", vm.toString(_gas), "|", vm.toString(_app))
    );
  }

  function _describe(string memory _scenario, string memory _description) internal pure {
    console.log(string.concat("SCENARIO|", _scenario, "|", _description));
  }

  function _prewarm() internal {
    bytes32 inner = keccak256(abi.encode(relayer, uint256(0)));
    for (uint256 slot = 0; slot < 16; slot++) {
      vm.store(address(executor), keccak256(abi.encode(slot, inner)), bytes32(uint256(1)));
    }
  }

  function _executeBatch(RelayCall[] memory _calls, uint256 _slot)
    internal
    returns (uint256[] memory gasUsed, uint256 batch, bytes32 root)
  {
    vm.prank(relayer);
    (root, gasUsed, batch) = executor.executeBatch(_calls, _slot);
  }

  function _receipt(
    uint256 _slot,
    bytes32,
    uint256 _batch,
    uint256 _gasUsed,
    uint256 _leafIndex,
    bytes32[] memory _path
  ) internal pure returns (ReceiptWitness memory) {
    return ReceiptWitness(_slot, _batch, _gasUsed, _leafIndex, _path);
  }

  function _executeAndClaim(RelayCall[] memory _calls, OutboxWitness[] memory _witnesses) internal {
    vm.prank(relayer);
    vault.executeAndClaim(_calls, _witnesses);
  }

  function _tipClaim(RelayRequest memory _request, OutboxWitness memory _outbox)
    internal
    view
    returns (LatencyTipClaim memory)
  {
    return LatencyTipClaim(_request, _outbox, lastProofEnd);
  }
}
