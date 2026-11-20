// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayVault} from "@core/RelayVault.sol";

contract DeployTest is Test {
  function test_deploysVault() public {
    assertGt(address(new RelayVault()).code.length, 0);
  }

  function test_deploysExecutor() public {
    assertGt(address(new RelayExecutor()).code.length, 0);
  }
}
