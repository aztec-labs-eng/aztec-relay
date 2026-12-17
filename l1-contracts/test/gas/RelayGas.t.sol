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
import {Claim, Execution, OutboxWitness, RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";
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
    vault = new RelayVault(executor, timestamper, LEDGER);
    sweeper = new SweepTarget();
    exiter = new ExitTarget(IOutbox(address(outbox)), IERC20(address(underlying)), BRIDGE, VERSION);
    token.mint(address(vault), 1e30);
    token.mint(relayer, 1);
    underlying.mint(address(exiter), 1e30);
    epoch = 100;
    checkpoint = epoch * 32;
    rollup.propose(checkpoint, epoch - 1, ETH_PER_FEE_ASSET);
    _describe("warmup", "The first sweep after setup. It writes cold storage, so it costs more than later sweeps.");
    _sweeps(1, "warmup");
  }

  function test_gas() public {
    _describe("sweep x1", "One request without a precondition, executed, then claimed after its epoch is proven.");
    _sweeps(1, "sweep x1");
    _describe("sweep x10", "Ten requests without a precondition, executed one per transaction and claimed in one.");
    _sweeps(10, "sweep x10");
    _describe(
      "exit", "One token exit whose precondition is its outbox message, executed and claimed in one transaction."
    );
    _exit(0, 32, 102, "exit");
    _describe(
      "exit+tip", "One token exit with a latency tip, four checkpoints before the end of an 8-checkpoint proof."
    );
    _exit(LATENCY_TIP, 8, 102, "exit+tip");
    _describe("exit+tip far", "One token exit with a latency tip, in the first checkpoint of a 32-checkpoint proof.");
    _exit(LATENCY_TIP, 32, 0, "exit+tip far");
    _describe(
      "proof", "An epoch root proof of 8 checkpoints, submitted to the rollup directly and through the timestamper."
    );
    _proofOverhead(8);
    _describe("deposit", "A deposit of fee asset into an app's balance in the vault.");
    _deposit();
  }

  function _describe(string memory _scenario, string memory _description) internal pure {
    console.log(string.concat("SCENARIO|", _scenario, "|", _description));
  }

  function _sweeps(uint256 _n, string memory _name) internal {
    RelayCall[] memory calls = new RelayCall[](_n);
    uint256 execGas;
    uint256 app;
    for (uint256 i = 0; i < _n; i++) {
      calls[i] = _sweepCall();
      vm.recordLogs();
      vm.prank(relayer);
      executor.execute(calls[i]);
      execGas += _measure();
      app += _callGas(vm.getRecordedLogs());
    }
    _log(_name, "execute", _n, execGas, app);
    uint256 claimGas = _claimSweeps(calls);
    _log(_name, "claim", _n, claimGas, 0);
    _log(_name, "TOTAL", _n, execGas + claimGas, app);
    _nextEpoch();
  }

  function _claimSweeps(RelayCall[] memory _calls) internal returns (uint256) {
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
    }
    vm.prank(relayer);
    vault.claim(claims);
    return _measure();
  }

  function _exit(uint128 _latencyTip, uint256 _checkpoints, uint256 _leafIndex, string memory _name) internal {
    RelayCall memory call;
    bytes32[] memory messages = new bytes32[](2);
    (call.request, call.args, messages[0]) = _exitRequest(_latencyTip);
    messages[1] = OutTree.messageHash(LEDGER, VERSION, address(vault), this.requestId(call.request));
    uint256[] memory at = new uint256[](2);
    at[0] = _leafIndex;
    at[1] = _leafIndex + 1;
    bytes32[][] memory paths = _prove(messages, at, _checkpoints);
    call.preconditionWitness = OutboxWitness(Epoch.wrap(epoch), _checkpoints, at[0], paths[0]);
    OutboxWitness memory witness = OutboxWitness(Epoch.wrap(epoch), _checkpoints, at[1], paths[1]);
    vm.recordLogs();
    vm.prank(relayer);
    vault.executeAndClaim(Execution(call, witness));
    _log(_name, "executeAndClaim", 1, _measure(), _callGas(vm.getRecordedLogs()));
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

  function requestId(RelayRequest calldata _relayRequest) external pure returns (bytes32) {
    return RelayLib.requestId(_relayRequest);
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
    timestamper.submitEpochRootProof(_proofArgs(first, first + _checkpoints - 1, root, 14_592));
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
    vm.warp(block.timestamp + 72 * 32);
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
}
