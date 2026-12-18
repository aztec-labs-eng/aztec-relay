// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall} from "@core/RelayLib.sol";
import {IOxidePortal} from "@oxide-l1/core/interfaces/IOxidePortal.sol";
import {OxideWithdrawer} from "@oxide/OxideWithdrawer.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {Test} from "forge-std/Test.sol";

contract MockOxidePortal {
  address public immutable TEE;
  bytes32 public withdrawn;

  error InvalidTeeSignature();

  constructor(address _tee) {
    TEE = _tee;
  }

  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external {
    require(ECDSA.recover(digest(_args), _args.teeSignature) == TEE, InvalidTeeSignature());
    withdrawn = keccak256(abi.encode(_args));
  }

  function digest(IOxidePortal.WithdrawArgs memory _args) public pure returns (bytes32) {
    return sha256(abi.encode(_args.checkpointNumber, _args.withdrawalId, _args.content));
  }
}

contract OxideWithdrawerTest is Test {
  uint64 internal constant DEADLINE = 1000;
  uint256 internal constant TEE_KEY = 1;
  uint256 internal constant OTHER_KEY = 2;

  RelayExecutor internal executor;
  OxideWithdrawer internal withdrawer;
  MockOxidePortal internal portal;

  function setUp() public {
    address rollup = makeAddr("rollup");
    vm.etch(rollup, hex"00");
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getEthPerFeeAsset.selector), abi.encode(uint256(1)));
    executor = new RelayExecutor(IRollup(rollup));
    withdrawer = new OxideWithdrawer();
    portal = new MockOxidePortal(vm.addr(TEE_KEY));
    vm.warp(DEADLINE);
  }

  function testFuzz_passesTheWithdrawalToThePortal(IOxidePortal.WithdrawArgs memory _args, bytes32[2] memory _signature)
    public
  {
    _args.content.amount = uint128(_args.content.amount);
    _args.content.proverTip = uint128(_args.content.proverTip);
    RelayCall memory relayCall = _relayCall(_args, _signature, TEE_KEY);
    executor.execute(relayCall);
    assertEq(portal.withdrawn(), keccak256(abi.encode(_args)));
  }

  function test_aWrongSignatureLeavesTheRequestToAnotherRelayer() public {
    IOxidePortal.WithdrawArgs memory args;
    args.userPayload = hex"010203";
    args.path = new bytes32[](3);
    bytes32[2] memory signature;

    RelayCall memory wrong = _relayCall(args, signature, OTHER_KEY);
    vm.expectRevert(IRelayExecutor.CallFailed.selector);
    executor.execute(wrong);
    bytes32 id = Hash.sha256ToField(abi.encode(wrong.request));
    (address relayer,) = executor.receipts(id);
    assertEq(relayer, address(0));

    RelayCall memory right = _relayCall(args, signature, TEE_KEY);
    address other = makeAddr("other relayer");
    vm.prank(other);
    executor.execute(right);
    (relayer,) = executor.receipts(id);
    assertEq(relayer, other);
  }

  function _relayCall(IOxidePortal.WithdrawArgs memory _args, bytes32[2] memory _signature, uint256 _teeKey)
    internal
    view
    returns (RelayCall memory relayCall)
  {
    _args.content.userPayloadHash = Hash.sha256ToField(_args.userPayload);
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_teeKey, portal.digest(_args));
    _args.teeSignature = abi.encodePacked(r, s, v);

    relayCall.args = abi.encodePacked(
      address(portal),
      _args.content.executor,
      uint128(_args.content.amount),
      uint128(_args.content.proverTip),
      _args.content.randomness,
      _signature,
      uint16(_args.userPayload.length),
      _args.userPayload,
      uint16(_args.relayerPayload.length),
      _args.relayerPayload
    );
    relayCall.request.target = address(withdrawer);
    relayCall.request.selector = uint32(OxideWithdrawer.withdraw.selector);
    relayCall.request.argsHash = Hash.sha256ToField(relayCall.args);
    relayCall.request.argsLen = uint32(relayCall.args.length);
    relayCall.request.hasPrecondition = true;
    relayCall.request.gasLimit = 10_000_000;
    relayCall.request.deadline = DEADLINE;

    uint256 siblings = _args.path.length;
    bytes32[] memory path = new bytes32[](siblings + 4);
    for (uint256 i = 0; i < siblings; i++) {
      path[i] = _args.path[i];
    }
    path[siblings] = bytes32(_args.checkpointNumber);
    path[siblings + 1] = _args.withdrawalId;
    path[siblings + 2] = r;
    path[siblings + 3] = bytes32(uint256(s) | uint256(v - 27) << 255);
    relayCall.preconditionWitness.epoch = Epoch.wrap(_args.epochNumber);
    relayCall.preconditionWitness.numCheckpointsInEpoch = _args.numCheckpointsInEpoch;
    relayCall.preconditionWitness.leafIndex = _args.leafIndex;
    relayCall.preconditionWitness.path = path;
  }
}
