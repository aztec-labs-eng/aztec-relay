// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, PublicInputArgs, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {Test, Vm, console} from "forge-std/Test.sol";
import {Claim, Execution, OutboxWitness, RelayCall, RelayLib, RelayRequest} from "../src/core/RelayLib.sol";

interface IExecutor {
  function execute(RelayCall calldata _call) external returns (uint256);
}

interface IVault {
  function claim(Claim[] calldata _claims) external returns (uint256);
  function executeAndClaim(Execution calldata _execution) external returns (uint256);
}

interface ITimestamper {
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external;
}

contract RelayRollupExt is MockRollup {
  mapping(uint256 checkpoint => uint256 price) internal prices;

  function ethPerFeeAssetAt(uint256 _checkpoint) external view returns (uint256) {
    return prices[_checkpoint];
  }
}

contract RelayRollup is RelayRollupExt {
  address internal immutable EXT = address(new RelayRollupExt());

  function setPrice(uint256 _checkpoint, uint256 _price) external {
    prices[_checkpoint] = _price;
  }

  function getEthPerFeeAsset() external returns (uint256) {
    (bool ok, bytes memory ret) =
      EXT.delegatecall(abi.encodeCall(RelayRollupExt.ethPerFeeAssetAt, (pendingCheckpointNumber)));
    require(ok);
    return abi.decode(ret, (uint256));
  }

  function getTips() external view returns (ChainTips memory) {
    return ChainTips({pending: pendingCheckpointNumber, proven: provenCheckpointNumber});
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    _proveRange(_args.start, _args.end, _args.args.proverId);
    outbox.insert(Epoch.wrap(epochs[_args.start]), _args.end - _args.start + 1, _args.args.outHash);
  }
}

contract NoopTarget {
  function run(uint256) external {}
}

abstract contract RelayHarness is Test {
  uint256 internal constant PATH = 10;
  uint256 internal constant LEAVES_PER_CHECKPOINT = 32;
  uint256 internal constant PRICE = 3_141_592_653_589;
  bytes32 internal constant LEDGER = 0x0018aca66bb33ee084ed2c272a67a4536554c5219f5bc2282b5d4fd7bb3d4b66;
  bytes32 internal constant APP = 0x002b4f8c1e1d3a5f6c7b8a9e0d1c2b3a4f5e6d7c8b9a0f1e2d3c4b5a69788796;
  bytes32 internal constant ARCHIVE = bytes32(uint256(0xA11CE));
  uint128 internal constant LATENCY_TIP = 150e18;

  RelayRollup internal relayRollup;
  IExecutor internal relayExecutor;
  ITimestamper internal timestamper;
  IVault internal vault;
  NoopTarget internal noop;
  address internal aztecRelayer = makeAddr("aztecRelayer");
  uint256 internal epoch = 100;
  uint256 internal nonce;

  function _deployRelay(address _rollup) internal {
    MintableToken aztec = new MintableToken("Aztec", "AZTEC", 18);
    vm.etch(_rollup, address(new RelayRollup()).code);
    relayRollup = RelayRollup(_rollup);
    relayRollup.setFeeAsset(IERC20(address(aztec)));
    relayExecutor = IExecutor(_create("RELAY_EXECUTOR_CODE", abi.encode(_rollup)));
    timestamper = ITimestamper(_create("PROOF_TIMESTAMPER_CODE", abi.encode(_rollup)));
    vault = IVault(_create("RELAY_VAULT_CODE", abi.encode(relayExecutor, timestamper, LEDGER)));
    noop = new NoopTarget();
    aztec.mint(address(vault), 1e30);
    aztec.mint(aztecRelayer, 1);
    relayRollup.setPrice(relayRollup.getPendingCheckpointNumber(), PRICE);
    _relay("warmup", address(noop), abi.encodeCall(NoopTarget.run, (1)), 100_000);
  }

  function _relay(string memory _name, address _target, bytes memory _calldata, uint64 _gasLimit) internal {
    _relay(_name, _target, _calldata, _gasLimit, 0);
  }

  function _relay(string memory _name, address _target, bytes memory _calldata, uint64 _gasLimit, uint256 _extraAppGas)
    internal
  {
    (bytes4 selector, bytes memory args) = _split(_calldata);
    RelayCall memory call;
    call.request = _request(_target, selector, args, _gasLimit, false, 0);
    call.args = args;
    vm.recordLogs();
    vm.prank(aztecRelayer, aztecRelayer);
    relayExecutor.execute(call);
    (uint256 app, uint256 execute) = _measure(vm.getRecordedLogs());

    RelayCall[] memory calls = new RelayCall[](1);
    calls[0] = call;
    uint256 claim = _claim(calls);
    _log(_name, app + _extraAppGas, execute, claim);
  }

  function _relayExit(
    string memory _name,
    address _target,
    bytes4 _selector,
    bytes memory _args,
    bytes32 _exitMessage,
    uint64 _gasLimit,
    uint256 _checkpoints,
    uint128 _latencyTip
  ) internal {
    RelayCall memory call;
    call.request = _request(_target, _selector, _args, _gasLimit, true, _latencyTip);
    call.args = _args;
    bytes32[] memory messages = new bytes32[](2);
    messages[0] = _exitMessage;
    messages[1] = _requestMessage(call.request);
    uint256[] memory at = new uint256[](2);
    at[0] = 3 * LEAVES_PER_CHECKPOINT + 6;
    at[1] = 4 * LEAVES_PER_CHECKPOINT + 6;
    bytes32[][] memory paths = _prove(messages, at, _checkpoints);
    call.preconditionWitness = OutboxWitness(Epoch.wrap(epoch), _checkpoints, at[0], paths[0]);
    OutboxWitness memory witness = OutboxWitness(Epoch.wrap(epoch), _checkpoints, at[1], paths[1]);
    epoch++;
    vm.recordLogs();
    vm.prank(aztecRelayer, aztecRelayer);
    vault.executeAndClaim(Execution(call, witness));
    (uint256 app, uint256 overhead) = _measure(vm.getRecordedLogs());
    _log(_name, app, overhead, 0);
  }

  function _claimOfTen() internal {
    RelayCall[] memory calls = new RelayCall[](10);
    for (uint256 i = 0; i < calls.length; i++) {
      bytes memory args = abi.encode(i);
      calls[i].request = _request(address(noop), NoopTarget.run.selector, args, 100_000, false, 0);
      calls[i].args = args;
      vm.prank(aztecRelayer, aztecRelayer);
      relayExecutor.execute(calls[i]);
    }
    console.log(string.concat("CLAIM10|", vm.toString(_claim(calls) / calls.length)));
  }

  function _claim(RelayCall[] memory _calls) private returns (uint256) {
    uint256 n = _calls.length;
    bytes32[] memory messages = new bytes32[](n);
    uint256[] memory at = new uint256[](n);
    for (uint256 i = 0; i < n; i++) {
      messages[i] = _requestMessage(_calls[i].request);
      at[i] = (i * 97 + 13) % (1 << PATH);
    }
    bytes32[][] memory paths = _prove(messages, at, 32);
    Claim[] memory claims = new Claim[](n);
    for (uint256 i = 0; i < n; i++) {
      claims[i] = Claim(_calls[i].request, OutboxWitness(Epoch.wrap(epoch), 32, at[i], paths[i]));
    }
    epoch++;
    vm.prank(aztecRelayer, aztecRelayer);
    vault.claim(claims);
    Vm.Gas memory g = vm.lastCallGas();
    require(g.gasRefunded == 0, "a claim refunds gas");
    return g.gasTotalUsed;
  }

  function _measure(Vm.Log[] memory _logs) private view returns (uint256 app, uint256 overhead) {
    Vm.Gas memory g = vm.lastCallGas();
    uint256 refund = uint256(int256(g.gasRefunded));
    require(refund <= g.gasTotalUsed / 5, "the refund is capped");
    bytes32 topic = keccak256("CallExecuted(bytes32,uint256)");
    for (uint256 i = 0; i < _logs.length; i++) {
      if (_logs[i].emitter == address(relayExecutor) && _logs[i].topics[0] == topic) {
        app = abi.decode(_logs[i].data, (uint256));
      }
    }
    require(app != 0, "no call was relayed");
    overhead = g.gasTotalUsed - app;
    app -= refund;
  }

  function _log(string memory _name, uint256 _app, uint256 _execute, uint256 _claimGas) private pure {
    console.log(
      string.concat("FLOW|", _name, "|", vm.toString(_app), "|", vm.toString(_execute), "|", vm.toString(_claimGas))
    );
  }

  function _prove(bytes32[] memory _messages, uint256[] memory _at, uint256 _checkpoints)
    private
    returns (bytes32[][] memory paths)
  {
    bytes32 root;
    (root, paths) = _tree(_messages, _at);
    uint256 first = _firstCheckpoint();
    for (uint256 i = 0; i < _checkpoints; i++) {
      relayRollup.setCheckpoint(first + i, ARCHIVE, epoch);
      relayRollup.setPrice(first + i, PRICE);
    }
    SubmitEpochRootProofArgs memory args;
    args.start = first;
    args.end = first + _checkpoints - 1;
    args.args = PublicInputArgs({
      previousArchive: 0,
      endArchive: 0,
      outHash: root,
      previousInboxRollingHash: 0,
      endInboxRollingHash: 0,
      proverId: aztecRelayer
    });
    args.headers = new ProposedHeader[](0);
    timestamper.submitEpochRootProof(args);
  }

  function _firstCheckpoint() internal view returns (uint256) {
    return relayRollup.getProvenCheckpointNumber() + 1;
  }

  function _tree(bytes32[] memory _messages, uint256[] memory _at)
    private
    view
    returns (bytes32 root, bytes32[][] memory paths)
  {
    bytes32[] memory level = new bytes32[](1 << PATH);
    for (uint256 i = 0; i < level.length; i++) {
      level[i] = bytes32(uint256(keccak256(abi.encode("leaf", epoch, i))) >> 8);
    }
    paths = new bytes32[][](_at.length);
    for (uint256 k = 0; k < _at.length; k++) {
      level[_at[k]] = _messages[k];
      paths[k] = new bytes32[](PATH);
    }
    for (uint256 h = 0; h < PATH; h++) {
      for (uint256 k = 0; k < _at.length; k++) {
        paths[k][h] = level[(_at[k] >> h) ^ 1];
      }
      bytes32[] memory next = new bytes32[](level.length / 2);
      for (uint256 i = 0; i < next.length; i++) {
        next[i] = Hash.sha256ToField(bytes.concat(level[2 * i], level[2 * i + 1]));
      }
      level = next;
    }
    root = level[0];
  }

  function _request(
    address _target,
    bytes4 _selector,
    bytes memory _args,
    uint64 _gasLimit,
    bool _precondition,
    uint128 _latencyTip
  ) private returns (RelayRequest memory request) {
    nonce++;
    request.app = APP;
    request.target = _target;
    request.selector = uint32(_selector);
    request.argsHash = Hash.sha256ToField(_args);
    request.hasPrecondition = _precondition;
    request.gasLimit = _gasLimit;
    request.maxAztecPerGas = 7_000_000_000_000;
    request.relayTip = 2.5e18;
    request.deadline = uint64(block.timestamp + 600);
    request.latencyTip = _latencyTip;
    request.latencyDeadline = _latencyTip == 0 ? 0 : uint64(block.timestamp + 3600);
    request.salt = bytes32(uint256(keccak256(abi.encode("salt", nonce))) >> 8);
  }

  function _requestMessage(RelayRequest memory _relayRequest) private view returns (bytes32) {
    return Hash.sha256ToField(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor(LEDGER, relayRollup.getVersion()),
        recipient: DataStructures.L1Actor(address(vault), block.chainid),
        content: this.relayRequestId(_relayRequest)
      })
    );
  }

  function relayRequestId(RelayRequest calldata _relayRequest) external pure returns (bytes32) {
    return RelayLib.requestId(_relayRequest);
  }

  function _split(bytes memory _calldata) private pure returns (bytes4 selector, bytes memory args) {
    selector = bytes4(_calldata);
    args = new bytes(_calldata.length - 4);
    for (uint256 i = 0; i < args.length; i++) {
      args[i] = _calldata[i + 4];
    }
  }

  function _create(string memory _env, bytes memory _args) private returns (address at) {
    bytes memory code = bytes.concat(vm.envBytes(_env), _args);
    assembly ("memory-safe") {
      at := create(0, add(code, 0x20), mload(code))
    }
    require(at != address(0), _env);
  }
}
