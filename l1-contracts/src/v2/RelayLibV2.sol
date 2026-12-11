// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {
  EthPerFeeAssetE12,
  EthValue,
  FeeAssetValue,
  PriceLib
} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";

library RelayLibV2 {
  error BadMultiproof();

  uint256 internal constant SELF_SETTLED = 1 << 191;

  function batchCommit(bytes32 root, uint256 executedAt) internal pure returns (bytes32) {
    return bytes32(
      (uint256(uint64(executedAt)) << 192)
        | (uint256(keccak256(abi.encodePacked(root, uint64(executedAt)))) & (SELF_SETTLED - 1))
    );
  }

  function leaf(bytes32 id, bytes32 app, address payee, uint256 owed, uint256 remainder, uint8 status, uint256 tip)
    internal
    pure
    returns (bytes32)
  {
    return keccak256(bytes.concat(keccak256(abi.encode(id, app, payee, owed, remainder, status, tip))));
  }

  function messageContent(bytes32 id, uint256 seq) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(id, seq));
  }

  function gasPayment(uint256 gasUsed, uint256 maxAztecPerGas, uint256 baseFee, uint256 ethPerFeeAsset)
    internal
    pure
    returns (uint256)
  {
    uint256 cost = FeeAssetValue.unwrap(
      PriceLib.toFeeAsset(EthValue.wrap(gasUsed * baseFee), EthPerFeeAssetE12.wrap(ethPerFeeAsset))
    );
    uint256 cap = gasUsed * maxAztecPerGas;
    return cost < cap ? cost : cap;
  }

  function pairKeccak(bytes32 l, bytes32 r) internal pure returns (bytes32 h) {
    assembly ("memory-safe") {
      mstore(0x00, l)
      mstore(0x20, r)
      h := keccak256(0x00, 0x40)
    }
  }

  function pairSha(bytes32 l, bytes32 r) internal view returns (bytes32 h) {
    assembly ("memory-safe") {
      mstore(0x00, l)
      mstore(0x20, r)
      if iszero(staticcall(gas(), 0x02, 0x00, 0x40, 0x00, 0x20)) { revert(0, 0) }
      h := shr(8, mload(0x00))
    }
  }

  function multiRoot(uint256[] memory gs, bytes32[] memory hs, bytes calldata nodes, bool sha)
    internal
    view
    returns (bytes32)
  {
    uint256 n = gs.length;
    if (n == 0) revert BadMultiproof();
    for (uint256 i = 1; i < n; i++) {
      if (gs[i] >= gs[i - 1]) revert BadMultiproof();
    }
    uint256[] memory pg = new uint256[](n);
    bytes32[] memory ph = new bytes32[](n);
    uint256 a;
    uint256 head;
    uint256 tail;
    uint256 k;
    while (true) {
      uint256 g;
      bytes32 h;
      if (a < n && (head == tail || gs[a] > pg[head])) {
        (g, h) = (gs[a], hs[a]);
        a++;
      } else if (head < tail) {
        (g, h) = (pg[head], ph[head]);
        head++;
      } else {
        revert BadMultiproof();
      }
      if (g == 1) {
        if (a != n || head != tail || k * 32 != nodes.length) revert BadMultiproof();
        return h;
      }
      if (g == 0) revert BadMultiproof();
      bytes32 sib;
      uint256 s = g ^ 1;
      if (a < n && gs[a] == s) {
        sib = hs[a];
        a++;
      } else if (head < tail && pg[head] == s) {
        sib = ph[head];
        head++;
      } else {
        if ((k + 1) * 32 > nodes.length) revert BadMultiproof();
        sib = bytes32(nodes[k * 32:k * 32 + 32]);
        k++;
      }
      if ((a < n && gs[a] == g) || (head < tail && pg[head] == g)) revert BadMultiproof();
      bytes32 p =
        g & 1 == 0 ? (sha ? pairSha(h, sib) : pairKeccak(h, sib)) : (sha ? pairSha(sib, h) : pairKeccak(sib, h));
      if (tail == n) {
        uint256 live = tail - head;
        for (uint256 j = 0; j < live; j++) {
          pg[j] = pg[head + j];
          ph[j] = ph[head + j];
        }
        head = 0;
        tail = live;
      }
      pg[tail] = g >> 1;
      ph[tail] = p;
      tail++;
    }
    revert BadMultiproof();
  }

  function shaRoot(bytes32 leafHash, uint256 index, bytes32[] calldata path) internal view returns (bytes32 node) {
    node = leafHash;
    uint256 at = index;
    for (uint256 i = 0; i < path.length; i++) {
      node = at & 1 == 1 ? pairSha(path[i], node) : pairSha(node, path[i]);
      at >>= 1;
    }
    if (at != 0) revert BadMultiproof();
  }

  function messageHash(bytes32 ledger, uint256 version, address recipient, bytes32 content)
    internal
    view
    returns (bytes32)
  {
    return Hash.sha256ToField(abi.encodePacked(ledger, version, recipient, block.chainid, content));
  }
}
