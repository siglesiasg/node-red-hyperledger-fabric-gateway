'use strict';

// End-to-end tests: real Node-RED runtime (node-red-node-test-helper) running the
// built nodes from dist/, talking gRPC through @hyperledger/fabric-gateway to an
// in-process fake peer that verifies every signature.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');

const pkg = require('../package.json');
const { createIdentity, buildBlock, buildBlockchainInfo } = require('./helpers/fabric-fixtures');
const { startFakePeer } = require('./helpers/fake-fabric-peer');

// NODE_RED_PATH=/path/to/node_modules/node-red runs the suite against another Node-RED release.
helper.init(require.resolve(process.env.NODE_RED_PATH || 'node-red'));

const root = path.resolve(__dirname, '..');
const allNodes = Object.values(pkg['node-red'].nodes).map((file) => require(path.join(root, file)));

const CHANNEL = 'mychannel';
const chainHash = crypto.randomBytes(32);
const blocks = [
  buildBlock({ number: 0, channel: CHANNEL, transactions: [{ txId: 'tx0', writes: [{ key: 'asset0', value: { n: 0 } }] }] }),
  buildBlock({
    number: 1,
    channel: CHANNEL,
    transactions: [
      { txId: 'tx1a', writes: [{ key: 'asset1', value: { n: 1 } }] },
      { txId: 'tx1b', writes: [{ key: 'asset2', isDelete: true }] },
    ],
  }),
];

let identity;
let fakePeer;

function configNodes(peerUrl) {
  return [
    { id: 'msp1', type: 'fabric-mspid', name: 'Org1', mspId: identity.mspId },
    { id: 'ident1', type: 'fabric-identity', name: 'user', mspIdSelector: 'msp1', certType: 'embeded' },
    { id: 'peer1', type: 'fabric-peer', name: 'peer0', url: peerUrl },
    { id: 'gw1', type: 'fabric-gateway', name: 'gw', peerSelectorGw: 'peer1' },
    { id: 'ch1', type: 'fabric-channel', name: 'ch', channel: CHANNEL },
    { id: 'cc1', type: 'fabric-contract', name: 'basic', contract: 'basic' },
  ];
}

/** Loads every node type with the flow; embedded cert and key travel as Node-RED credentials, as in the editor. */
function load(flow) {
  return helper.load(allNodes, flow, { ident1: { cert: identity.certB64, privateKey: identity.keyB64 } });
}

const connection = { gatewaySelector: 'gw1', identitySelector: 'ident1', channelSelector: 'ch1' };

/** Sends msg into `inputId` and resolves with the first message reaching helper node `outId`, or rejects on node error. */
function roundTrip(inputId, outId, msg) {
  const input = helper.getNode(inputId);
  const out = helper.getNode(outId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for output')), 5000);
    out.on('input', (m) => {
      clearTimeout(timer);
      resolve(m);
    });
    input.on('call:error', (call) => {
      clearTimeout(timer);
      reject(call.args[0]);
    });
    input.receive(msg);
  });
}

/** Polls the checkpoint file until `done(state)` holds; tolerates reads that race with a write. Returns the last state. */
async function waitForCheckpoint(file, done) {
  let state;
  for (let i = 0; i < 100; i++) {
    try {
      state = JSON.parse(await fs.readFile(file, 'utf8'));
      if (done(state)) {
        return state;
      }
    } catch {
      // File is being rewritten; try again.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return state;
}

describe('Node-RED flows against a fake Fabric peer', () => {
  before(async () => {
    identity = createIdentity();
    fakePeer = await startFakePeer({
      publicKey: identity.publicKey,
      onEvaluate: ({ chaincode, fn, args }) => {
        if (chaincode === 'qscc' && fn === 'GetChainInfo') {
          return buildBlockchainInfo({ height: 2, currentBlockHash: chainHash });
        }
        if (chaincode === 'qscc' && fn === 'GetBlockByNumber') {
          return blocks[Number(args[1])];
        }
        if (fn === 'Fail') {
          throw Object.assign(new Error('chaincode exploded'), { code: 2, details: 'chaincode exploded' });
        }
        return { fn, args };
      },
      onEndorse: ({ fn, args }) => ({ submitted: fn, args }),
      blocks: () => blocks,
    });
    await new Promise((resolve) => helper.startServer(resolve));
  });

  afterEach(async () => {
    await helper.unload();
  });

  after(async () => {
    await new Promise((resolve) => helper.stopServer(resolve));
    await fakePeer.stop();
  });

  test('all node types register and load', async () => {
    const flow = [...configNodes(fakePeer.url), { id: 'ev1', type: 'fabric-cc-evaluate', ...connection, contractSelector: 'cc1', transaction: 'X' }];
    await load(flow);
    for (const type of Object.keys(pkg['node-red'].nodes)) {
      assert.ok(helper._RED.nodes.getType(type), `type ${type} not registered`);
    }
    assert.ok(helper.getNode('ev1'));
  });

  test('fabric-cc-evaluate evaluates with config args', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'ev1', type: 'fabric-cc-evaluate', ...connection, contractSelector: 'cc1', transaction: 'ReadAsset', args: '["asset1"]', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const msg = await roundTrip('ev1', 'out1', { payload: {} });

    assert.deepEqual(msg.payload, {
      transaction: { name: 'ReadAsset', args: ['asset1'] },
      result: { fn: 'ReadAsset', args: ['asset1'] },
    });
    const call = fakePeer.calls.findLast((c) => c.type === 'evaluate');
    assert.equal(call.channel, CHANNEL);
    assert.equal(call.chaincode, 'basic');
    assert.equal(call.mspId, identity.mspId);
  });

  test('fabric-cc-evaluate takes transaction name and args from the payload', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'ev1', type: 'fabric-cc-evaluate', ...connection, contractSelector: 'cc1', transaction: 'ReadAsset', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const msg = await roundTrip('ev1', 'out1', { payload: { transaction: { name: 'GetAll', args: ['a', 'b'] } } });
    assert.deepEqual(msg.payload.result, { fn: 'GetAll', args: ['a', 'b'] });
  });

  test('fabric-cc-submit endorses, submits and waits for commit', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'sb1', type: 'fabric-cc-submit', ...connection, contractSelector: 'cc1', transaction: 'CreateAsset', args: '["asset9","blue"]', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const before = fakePeer.calls.length;
    const msg = await roundTrip('sb1', 'out1', { payload: {} });

    assert.deepEqual(msg.payload.result, { submitted: 'CreateAsset', args: ['asset9', 'blue'] });
    const types = fakePeer.calls.slice(before).map((c) => c.type);
    assert.deepEqual(types, ['endorse', 'submit', 'commitStatus']);
  });

  test('fabric-cc-generic honours actionType', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'gn1', type: 'fabric-cc-generic', ...connection, contractSelector: 'cc1', transaction: 'Ping', args: '[]', actionType: 'evaluate', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const msg = await roundTrip('gn1', 'out1', { payload: {} });
    assert.deepEqual(msg.payload.result, { fn: 'Ping', args: [] });
  });

  test('gateway errors reach the node as errors', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'ev1', type: 'fabric-cc-evaluate', ...connection, contractSelector: 'cc1', transaction: 'Fail', args: '[]', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    await assert.rejects(roundTrip('ev1', 'out1', { payload: {} }), /chaincode exploded/);
  });

  test('fabric-channel-info returns height and last block hash', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'ci1', type: 'fabric-channel-info', ...connection, wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const msg = await roundTrip('ci1', 'out1', { payload: {} });
    assert.deepEqual(msg.payload.result, { height: 2, lastBlockHash: chainHash.toString('base64') });
    assert.deepEqual(fakePeer.calls.findLast((c) => c.type === 'evaluate').args, [CHANNEL]);
  });

  test('fabric-block-info decodes a block by number', async () => {
    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'bi1', type: 'fabric-block-info', ...connection, method: 'number', blockNumber: '1', wires: [['out1']] },
      { id: 'out1', type: 'helper' },
    ];
    await load(flow);
    const msg = await roundTrip('bi1', 'out1', { payload: {} });
    const block = msg.payload.result;
    assert.equal(block.blockNumber, 1);
    assert.deepEqual(block.transactions.map((t) => t.transactionId), ['tx1a', 'tx1b']);
    assert.equal(block.transactions[1].rawData[0].isDelete, true);
  });

  test('fabric-block-listener streams blocks and the commit node checkpoints them', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nr-fabric-cp-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const checkpointerPath = path.join(dir, 'checkpoint.json');

    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'bl1', type: 'fabric-block-listener', ...connection, sendTransactions: 'false', checkpointerPath, wires: [['out1', 'cm1']] },
      { id: 'cm1', type: 'fabric-block-listener-commit' },
      { id: 'out1', type: 'helper' },
    ];

    const received = [];
    const gotBlocks = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`only got ${received.length} blocks`)), 5000);
      load(flow).then(() => {
        helper.getNode('out1').on('input', (msg) => {
          received.push(msg.payload.event);
          if (received.length === blocks.length) {
            clearTimeout(timer);
            resolve();
          }
        });
      }, reject);
    });
    await gotBlocks;

    assert.deepEqual(received.map((b) => b.blockNumber), [0, 1]);
    assert.equal(received[1].transactions.length, 2);

    // The commit node runs after the helper; give it a moment to write the checkpoint.
    const checkpoint = await waitForCheckpoint(checkpointerPath, (c) => Number(c.blockNumber) === 2);
    assert.equal(Number(checkpoint.blockNumber), 2, 'next block to read after committing block 1');
  });

  test('fabric-block-listener in transaction mode emits one message per transaction', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nr-fabric-cp-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const checkpointerPath = path.join(dir, 'checkpoint.json');

    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'bl2', type: 'fabric-block-listener', ...connection, sendTransactions: 'true', checkpointerPath, wires: [['out1', 'cm1']] },
      { id: 'cm1', type: 'fabric-block-listener-commit' },
      { id: 'out1', type: 'helper' },
    ];

    const expected = blocks.reduce((n, b) => n + b.getData().getDataList().length, 0);
    const received = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`only got ${received.length} transactions`)), 5000);
      load(flow).then(() => {
        helper.getNode('out1').on('input', (msg) => {
          received.push({ tx: msg.payload.event, lock: msg._lockSession });
          if (received.length === expected) {
            clearTimeout(timer);
            resolve();
          }
        });
      }, reject);
    });

    assert.deepEqual(received.map((r) => r.tx.transactionId), ['tx0', 'tx1a', 'tx1b']);
    assert.deepEqual(received.map((r) => r.lock), ['bl2-0-0', 'bl2-1-0', 'bl2-1-1']);

    const checkpoint = await waitForCheckpoint(checkpointerPath, (c) => Number(c.blockNumber) === 1 && c.transactionId === '2');
    assert.equal(Number(checkpoint.blockNumber), 1);
    assert.equal(checkpoint.transactionId, '2', 'next transaction index after committing tx 1 of block 1');
  });

  test('fabric-block-listener resumes after the last committed transaction', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nr-fabric-cp-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const checkpointerPath = path.join(dir, 'checkpoint.json');
    // State left by a previous run that committed block 1 / tx 0: next to process is block 1 / tx 1.
    await fs.writeFile(checkpointerPath, JSON.stringify({ blockNumber: '1', transactionId: '1' }));

    const flow = [
      ...configNodes(fakePeer.url),
      { id: 'bl3', type: 'fabric-block-listener', ...connection, sendTransactions: 'true', checkpointerPath, wires: [['out1', 'cm1']] },
      { id: 'cm1', type: 'fabric-block-listener-commit' },
      { id: 'out1', type: 'helper' },
    ];

    const received = [];
    await load(flow);
    helper.getNode('out1').on('input', (msg) => received.push(msg.payload.event.transactionId));
    // The fake peer replays every block; give the listener time to skip and emit.
    await new Promise((r) => setTimeout(r, 300));

    assert.deepEqual(received, ['tx1b']);
  });

  test('the fake peer never saw a bad signature', () => {
    assert.deepEqual(fakePeer.signatureFailures, []);
  });
});
