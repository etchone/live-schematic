'use strict';

// Synthetic module graphs with logic blocks. The real backend fixtures carry
// no logic blocks, so the folding, grouping and overlap behaviour is exercised
// against small graphs whose members, boundary nets and parents are explicit.

const assign = (name, reads = [], writes = [], extra = {}) => ({
  name,
  kind: 'assign',
  domain_id: null,
  enables: [],
  accesses: [
    ...reads.map((net) => ({ net, role: 'read' })),
    ...writes.map((net) => ({ net, role: 'write' })),
  ],
  source: null,
  ...extra,
});

const net = (name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] });

const makeGraph = ({
  name = 'logic',
  ports = [],
  instances = [],
  domains = [],
  nets = [],
  blocks = [],
  logic_blocks = [],
} = {}) => ({ name, parameters: {}, ports, instances, domains, nets, blocks, logic_blocks });

// alpha (7) directly owns fa and contains inner (10), which owns fb. beta (8)
// owns fc and fd. empty (11) owns nothing. The nets cross both the alpha and
// the inner outline: in1 enters alpha, mid1 is internal to alpha but leaves
// inner, out1 leaves both.
function logicGraph() {
  return makeGraph({
    name: 'logic',
    ports: [
      { name: 'in1', direction: 'input', bit_width: 1, source: null },
      { name: 'in2', direction: 'input', bit_width: 1, source: null },
      { name: 'out1', direction: 'output', bit_width: 1, source: null },
      { name: 'out2', direction: 'output', bit_width: 1, source: null },
    ],
    nets: ['in1', 'mid1', 'out1', 'in2', 'mid2', 'out2'].map(net),
    blocks: [
      assign('fa', ['in1'], ['mid1']),
      assign('fb', ['mid1'], ['out1']),
      assign('fc', ['in2'], ['mid2']),
      assign('fd', ['mid2'], ['out2']),
    ],
    logic_blocks: [
      { id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'block', name: 'fa' }, { kind: 'logic_block', name: 'inner' }] },
      { id: 10, name: 'inner', parent_id: 7, members: [{ kind: 'block', name: 'fb' }] },
      { id: 8, name: 'beta', parent_id: null, members: [{ kind: 'block', name: 'fc' }, { kind: 'block', name: 'fd' }] },
      { id: 11, name: 'empty', parent_id: null, members: [] },
    ],
  });
}

// u1 and fa belong to alpha (7); u2 and fg belong to no logic block; fb belongs
// to beta (8). Instances resolve their pins from the leaf target graph.
function mixedGraph() {
  return makeGraph({
    name: 'mixed',
    instances: [
      { name: 'u1', target: 'leaf', parameters: {}, source: null },
      { name: 'u2', target: 'leaf', parameters: {}, source: null },
    ],
    blocks: [assign('fa'), assign('fb'), assign('fg')],
    logic_blocks: [
      { id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'instance', name: 'u1' }, { kind: 'block', name: 'fa' }] },
      { id: 8, name: 'beta', parent_id: null, members: [{ kind: 'block', name: 'fb' }] },
    ],
  });
}

// Two root blocks, each enclosing one function block of the same height. Fixed
// member points control whether the expanded frames overlap.
function twoBlockGraph() {
  return makeGraph({
    name: 'two-block',
    blocks: [assign('a'), assign('b')],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b' }] },
    ],
  });
}

// A (1) encloses a and c; B (2) encloses b. The drag tests move a to grow A's
// frame and then let it reach B.
function growthGraph() {
  return makeGraph({
    name: 'growth',
    blocks: [assign('a'), assign('c'), assign('b')],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }, { kind: 'block', name: 'c' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b' }] },
    ],
  });
}

// A fixture for a render whose logic-block membership changes: graph 1 has A
// owning a and B owning b; graph 2 adds c to A, which makes A's frame overlap B.
function renderChangeGraphs() {
  const before = makeGraph({
    name: 'render-change',
    blocks: [assign('a'), assign('c'), assign('b')],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b' }] },
    ],
  });
  const after = structuredClone(before);
  after.logic_blocks[0].members.push({ kind: 'block', name: 'c' });
  return { before, after };
}

// P (10) contains child C (11), which contains fc; P also directly owns fd.
// S (12) is a root sibling block owning fs.
function recursiveOverlapGraph() {
  return makeGraph({
    name: 'recursive-overlap',
    blocks: [assign('fc'), assign('fd'), assign('fs')],
    logic_blocks: [
      { id: 10, name: 'P', parent_id: null, members: [{ kind: 'block', name: 'fd' }] },
      { id: 11, name: 'C', parent_id: 10, members: [{ kind: 'block', name: 'fc' }] },
      { id: 12, name: 'S', parent_id: null, members: [{ kind: 'block', name: 'fs' }] },
    ],
  });
}

module.exports = {
  assign,
  net,
  makeGraph,
  logicGraph,
  mixedGraph,
  twoBlockGraph,
  growthGraph,
  renderChangeGraphs,
  recursiveOverlapGraph,
};
