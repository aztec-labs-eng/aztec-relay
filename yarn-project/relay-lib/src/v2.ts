import { type Address, type Hex, concat, encodeAbiParameters, keccak256, numberToHex, sha256, size, slice } from 'viem';

import { type MessageDomain, requestMessageLeaf } from './outbox.js';

export const OUTCOME_BYTES = 73;
const SELF_SETTLED = 1n << 191n;
const MAX_RECEIPT_DEPTH = 16;
const ZERO: Hex = '0x0000000000000000000000000000000000000000000000000000000000000000';

export interface V2Outcome {
  id: Hex;
  gasUsed: bigint;
  status: number;
  owed: bigint;
  remainder: bigint;
  tip: bigint;
}

export interface V2Group {
  epoch: bigint;
  numCheckpoints: number;
  batches: Hex;
  outboxNodes: Hex;
  outboxOrder: Hex;
}

export interface OutboxPath {
  leafIndex: bigint;
  path: Hex[];
}

export interface V2Receipt {
  payee: Address;
  position: bigint;
  root: Hex;
  executedAt: bigint;
  index: number;
  outcome: V2Outcome;
}

export interface V2SettleItem {
  app: Hex;
  receipt: V2Receipt;
  batch: readonly { app: Hex; outcome: V2Outcome }[];
  epoch: bigint;
  numCheckpoints: number;
  outbox: OutboxPath;
  seq: bigint;
}

export function v2BatchCommit(root: Hex, executedAt: bigint): Hex {
  const h = BigInt(keccak256(concat([root, numberToHex(executedAt, { size: 8 })]))) & (SELF_SETTLED - 1n);
  return numberToHex((executedAt << 192n) | h, { size: 32 });
}

export function v2CommitMatches(slot: Hex, root: Hex, executedAt: bigint): boolean {
  return (BigInt(slot) & ~SELF_SETTLED) === BigInt(v2BatchCommit(root, executedAt));
}

export function decodeV2Outcomes(out: Hex): V2Outcome[] {
  const n = size(out) / OUTCOME_BYTES;
  if (!Number.isInteger(n)) {
    throw new Error('Relay v2 outcomes of a wrong length');
  }
  const result: V2Outcome[] = [];
  for (let i = 0; i < n; i++) {
    const o = i * OUTCOME_BYTES;
    result.push({
      id: slice(out, o, o + 32),
      gasUsed: BigInt(slice(out, o + 32, o + 36)),
      status: Number(slice(out, o + 36, o + 37)),
      owed: BigInt(slice(out, o + 37, o + 49)),
      remainder: BigInt(slice(out, o + 49, o + 61)),
      tip: BigInt(slice(out, o + 61, o + 73)),
    });
  }
  return result;
}

export function v2Leaf(app: Hex, payee: Address, outcome: V2Outcome): Hex {
  return keccak256(
    keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'bytes32' },
          { type: 'address' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint8' },
          { type: 'uint256' },
        ],
        [outcome.id, app, payee, outcome.owed, outcome.remainder, outcome.status, outcome.tip],
      ),
    ),
  );
}

export function v2MessageContent(requestId: Hex, seq: bigint): Hex {
  const h = BigInt(sha256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [requestId, seq])));
  return numberToHex(h >> 8n, { size: 32 });
}

export function v2RequestMessageLeaf(requestId: Hex, seq: bigint, domain: MessageDomain) {
  return requestMessageLeaf(v2MessageContent(requestId, seq), domain);
}

function pairKeccak(l: Hex, r: Hex): Hex {
  return keccak256(concat([l, r]));
}

function pairSha(l: Hex, r: Hex): Hex {
  return concat(['0x00', slice(sha256(concat([l, r])), 0, 31)]);
}

function depthOf(n: number): number {
  let d = 0;
  while (1 << d < n) {
    d++;
  }
  return d;
}

export function v2ReceiptTree(leaves: readonly Hex[]): { depth: number; root: Hex; node: (g: bigint) => Hex } {
  const depth = depthOf(leaves.length);
  const levels: Hex[][] = [leaves.slice()];
  for (let d = 0; d < depth; d++) {
    const below = levels[d];
    const up: Hex[] = [];
    for (let i = 0; i < Math.ceil(below.length / 2); i++) {
      up.push(pairKeccak(below[2 * i], below[2 * i + 1] ?? ZERO));
    }
    levels.push(up);
  }
  const node = (g: bigint): Hex => {
    const level = depth - (g.toString(2).length - 1);
    const index = Number(g - (1n << BigInt(depth - level)));
    return levels[level][index] ?? ZERO;
  };
  return { depth, root: levels[depth][0], node };
}

export function multiproofNodes(gs: readonly bigint[], node: (g: bigint) => Hex): Hex[] {
  for (let i = 1; i < gs.length; i++) {
    if (gs[i] >= gs[i - 1]) {
      throw new Error('Multiproof leaves must be strictly decreasing');
    }
  }
  const queue: bigint[] = [];
  let head = 0;
  let a = 0;
  const nodes: Hex[] = [];
  for (;;) {
    let g: bigint;
    if (a < gs.length && (head === queue.length || gs[a] > queue[head])) {
      g = gs[a++];
    } else {
      g = queue[head++];
    }
    if (g === 1n) {
      return nodes;
    }
    const s = g ^ 1n;
    if (a < gs.length && gs[a] === s) {
      a++;
    } else if (head < queue.length && queue[head] === s) {
      head++;
    } else {
      nodes.push(node(s));
    }
    queue.push(g >> 1n);
  }
}

export function multiRoot(gs: readonly bigint[], hs: readonly Hex[], nodes: readonly Hex[], sha: boolean): Hex {
  const pair = sha ? pairSha : pairKeccak;
  const queue: { g: bigint; h: Hex }[] = [];
  let head = 0;
  let a = 0;
  let k = 0;
  for (;;) {
    let cur: { g: bigint; h: Hex };
    if (a < gs.length && (head === queue.length || gs[a] > queue[head].g)) {
      cur = { g: gs[a], h: hs[a] };
      a++;
    } else if (head < queue.length) {
      cur = queue[head++];
    } else {
      throw new Error('Bad multiproof');
    }
    if (cur.g === 1n) {
      if (a !== gs.length || head !== queue.length || k !== nodes.length) {
        throw new Error('Bad multiproof');
      }
      return cur.h;
    }
    const s = cur.g ^ 1n;
    let sib: Hex;
    if (a < gs.length && gs[a] === s) {
      sib = hs[a++];
    } else if (head < queue.length && queue[head].g === s) {
      sib = queue[head++].h;
    } else if (k < nodes.length) {
      sib = nodes[k++];
    } else {
      throw new Error('Bad multiproof');
    }
    queue.push({ g: cur.g >> 1n, h: (cur.g & 1n) === 0n ? pair(cur.h, sib) : pair(sib, cur.h) });
  }
}

export function outboxLeafId(p: OutboxPath): bigint {
  return (1n << BigInt(p.path.length)) + p.leafIndex;
}

export function outboxMultiproof(paths: readonly OutboxPath[]): { gs: bigint[]; nodes: Hex[]; order: number[] } {
  const known = new Map<bigint, Hex>();
  for (const p of paths) {
    let g = outboxLeafId(p);
    for (const sibling of p.path) {
      known.set(g ^ 1n, sibling);
      g >>= 1n;
    }
  }
  const order = paths.map((_, i) => i).sort((x, y) => (outboxLeafId(paths[y]) > outboxLeafId(paths[x]) ? 1 : -1));
  const gs = order.map(i => outboxLeafId(paths[i]));
  const nodes = multiproofNodes(gs, g => {
    const h = known.get(g);
    if (!h) {
      throw new Error('An Outbox node is missing from the paths');
    }
    return h;
  });
  return { gs, nodes, order };
}

function encodeBatch(items: readonly V2SettleItem[], apps: Hex[], flat: OutboxPath[]): Hex {
  const { payee, position, executedAt } = items[0].receipt;
  const tree = v2ReceiptTree(items[0].batch.map(({ app, outcome }) => v2Leaf(app, payee, outcome)));
  if (tree.depth > MAX_RECEIPT_DEPTH) {
    throw new Error('A batch too large to settle');
  }
  const sorted = items.slice().sort((x, y) => y.receipt.index - x.receipt.index);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].receipt.index === sorted[i - 1].receipt.index) {
      throw new Error('A request twice in one settle group');
    }
  }
  const encoded = sorted.map(item => {
    let a = apps.findIndex(app => app.toLowerCase() === item.app.toLowerCase());
    if (a < 0) {
      a = apps.push(item.app) - 1;
    }
    if (a > 255) {
      throw new Error('Too many apps in one settle');
    }
    const leafId = outboxLeafId(item.outbox);
    if (leafId >= 1n << 32n) {
      throw new Error('An Outbox leaf id too large');
    }
    if (item.seq >= 1n << 40n) {
      throw new Error('A sequence number too large');
    }
    flat.push(item.outbox);
    const { outcome } = item.receipt;
    return concat([
      outcome.id,
      numberToHex(a, { size: 1 }),
      numberToHex(outcome.owed, { size: 12 }),
      numberToHex(outcome.remainder, { size: 12 }),
      numberToHex(outcome.tip, { size: 12 }),
      numberToHex(outcome.status, { size: 1 }),
      numberToHex(item.receipt.index, { size: 2 }),
      numberToHex(leafId, { size: 4 }),
      numberToHex(item.seq, { size: 5 }),
    ]);
  });
  const nodes = multiproofNodes(
    sorted.map(item => (1n << BigInt(tree.depth)) + BigInt(item.receipt.index)),
    tree.node,
  );
  if (nodes.length > 255 || sorted.length > 0xffff || position >= 1n << 16n) {
    throw new Error('A batch too large to settle');
  }
  return concat([
    payee,
    numberToHex(position, { size: 2 }),
    numberToHex(tree.depth, { size: 1 }),
    numberToHex(executedAt, { size: 8 }),
    numberToHex(sorted.length, { size: 2 }),
    numberToHex(nodes.length, { size: 1 }),
    ...encoded,
    ...nodes,
  ]);
}

export function v2SettleArgs(items: readonly V2SettleItem[]): { apps: Hex[]; groups: V2Group[] } {
  const epochs = new Map<string, Map<string, V2SettleItem[]>>();
  for (const item of items) {
    const key = `${item.epoch}:${item.numCheckpoints}`;
    const batches = epochs.get(key) ?? new Map<string, V2SettleItem[]>();
    epochs.set(key, batches);
    const batch = `${item.receipt.payee.toLowerCase()}:${item.receipt.position}:${item.receipt.root}`;
    batches.set(batch, [...(batches.get(batch) ?? []), item]);
  }
  const apps: Hex[] = [];
  const groups = [...epochs.values()].map(batches => {
    const first = [...batches.values()][0][0];
    const flat: OutboxPath[] = [];
    const records = [...batches.values()].map(batch => encodeBatch(batch, apps, flat));
    const ob = outboxMultiproof(flat);
    return {
      epoch: first.epoch,
      numCheckpoints: first.numCheckpoints,
      batches: concat(records),
      outboxNodes: concat(ob.nodes),
      outboxOrder: concat(ob.order.map(i => numberToHex(i, { size: 2 }))),
    };
  });
  return { apps, groups };
}
