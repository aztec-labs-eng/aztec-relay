// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall} from "@core/RelayLib.sol";
import {Test} from "forge-std/Test.sol";

contract MockRollup {
  uint256 internal constant GET_ETH_PER_FEE_ASSET_GAS = 11_100;

  function getEthPerFeeAsset() external view returns (uint256) {
    uint256 start = gasleft();
    while (start - gasleft() < GET_ETH_PER_FEE_ASSET_GAS) {}
    return 1e12;
  }
}

contract BurningTarget {
  fallback() external {
    while (gasleft() > 100_000) {}
  }
}

contract ExhaustingTarget {
  fallback() external {
    while (gasleft() > 100) {}
  }
}

/// forge-config: default.isolate = true
contract RelayExecutorGasTest is Test {
  uint256 internal constant PATH_LENGTH = 22;
  uint256 internal constant MAX_ARGS_LENGTH = 2048 * 31;
  uint256 internal constant MAX_OVERPAID_GAS = 2000;
  uint256 internal constant ARGS_BYTES_PER_OVERPAID_GAS = 2;

  RelayExecutor internal executor;
  address internal burning;
  address internal exhausting;
  address internal empty = makeAddr("empty");
  address internal relayer = makeAddr("relayer");
  RelayCall internal relayCall;
  uint256 internal salt = type(uint256).max;

  function setUp() public {
    executor = new RelayExecutor(IRollup(address(new MockRollup())));
    burning = address(new BurningTarget());
    exhausting = address(new ExhaustingTarget());
    vm.fee(1);
    vm.txGasPrice(1);
    vm.deal(relayer, 1 ether);
  }

  function test_thePaidGasCoversTheTransaction() public {
    uint256[6] memory lengths = [uint256(0), 1, 32, 1024, 4096, 16_384];
    for (uint256 i = 0; i < lengths.length; i++) {
      for (uint256 precondition = 0; precondition < 2; precondition++) {
        (uint256 paidGas, uint256 txGas) = _execute(burning, 1_000_000, lengths[i], precondition == 1);
        assertGe(paidGas, txGas);
        assertLe(paidGas - txGas, MAX_OVERPAID_GAS + lengths[i] / ARGS_BYTES_PER_OVERPAID_GAS);
      }
    }
  }

  function test_thePaidGasCoversTheLongestArgs() public {
    for (uint256 precondition = 0; precondition < 2; precondition++) {
      (uint256 paidGas, uint256 txGas) = _execute(burning, 3_000_000, MAX_ARGS_LENGTH, precondition == 1);
      assertGe(paidGas, txGas);
    }
  }

  function test_thePaidGasCoversACallThatUsesItsWholeGasLimit() public {
    address delegated = makeAddr("delegated");
    vm.etch(delegated, abi.encodePacked(hex"ef0100", exhausting));
    address[2] memory targets = [exhausting, delegated];
    for (uint256 i = 0; i < targets.length; i++) {
      for (uint256 precondition = 0; precondition < 2; precondition++) {
        (uint256 paidGas, uint256 txGas) = _execute(targets[i], 1_000_000, 0, precondition == 1);
        assertGe(paidGas, txGas);
      }
    }
  }

  function test_thePaidGasCoversTheCalldataFloor() public {
    uint256[2] memory lengths = [uint256(4096), MAX_ARGS_LENGTH];
    for (uint256 i = 0; i < lengths.length; i++) {
      for (uint256 precondition = 0; precondition < 2; precondition++) {
        (uint256 paidGas, uint256 txGas) = _execute(empty, 1_000_000, lengths[i], precondition == 1);
        assertGe(paidGas, txGas);
      }
    }
  }

  function _execute(address _target, uint64 _gasLimit, uint256 _argsLength, bool _precondition)
    internal
    returns (uint256 paidGas, uint256 txGas)
  {
    RelayCall storage c = relayCall;
    bytes memory args = new bytes(_argsLength);
    for (uint256 i = 0; i < _argsLength; i++) {
      args[i] = 0xff;
    }
    c.args = args;
    delete c.preconditionWitness;
    if (_precondition) {
      c.preconditionWitness.epoch = Epoch.wrap(type(uint32).max);
      c.preconditionWitness.numCheckpointsInEpoch = type(uint8).max;
      c.preconditionWitness.leafIndex = type(uint32).max;
      for (uint256 i = 0; i < PATH_LENGTH; i++) {
        c.preconditionWitness.path.push(bytes32(type(uint256).max));
      }
    }
    c.request.app = bytes32(type(uint256).max);
    c.request.target = _target;
    c.request.selector = type(uint32).max;
    c.request.argsHash = Hash.sha256ToField(args);
    c.request.argsLen = uint32(_argsLength);
    c.request.hasPrecondition = _precondition;
    c.request.gasLimit = _gasLimit;
    c.request.maxAztecPerGas = type(uint128).max;
    c.request.maxPriorityAztecPerGas = type(uint128).max;
    c.request.relayTip = type(uint128).max;
    c.request.deadline = type(uint64).max;
    c.request.latencyTip = type(uint128).max;
    c.request.latencyDeadline = type(uint64).max;
    c.request.salt = bytes32(salt--);

    RelayCall memory call = c;
    vm.prank(relayer);
    executor.execute(call);
    txGas = vm.lastCallGas().gasTotalUsed;
    (, paidGas) = executor.receipts(Hash.sha256ToField(abi.encode(call.request)));
  }
}
