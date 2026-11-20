// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

contract MockSweeper {
  mapping(bytes32 id => bool) public swept;

  error AlreadySwept();

  function sweep(bytes32 _id) external {
    require(!swept[_id], AlreadySwept());
    swept[_id] = true;
  }
}
