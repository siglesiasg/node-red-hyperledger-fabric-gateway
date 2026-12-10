'use strict';

// Unit tests over the compiled library code (dist/), using the real
// @hyperledger/fabric-gateway and @hyperledger/fabric-protos packages.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createIdentity, buildBlock, buildBlockchainInfo } = require('./helpers/fabric-fixtures');
const { assertDefined, getTransactionName, newIdentity } = require('../dist/libs/fabric-functions');
const { buildBlockDecoder, buildChannelInfoDecoder, buildGenericDecoder } = require('../dist/libs/fabric-decoder');
const { buildBlockEventModel } = require('../dist/models/block.model');

function identityConfig(identity, extra = {}) {
  return { identity: { identitySelector: 'id1', mspId: { mspId: identity.mspId }, ...extra } };
}

describe('newIdentity', () => {
  test('builds identity and a working signer from embedded base64 PEM', async () => {
    const identity = createIdentity();
    const { identity: id, signer } = await newIdentity(
      identityConfig(identity, { certType: 'embeded', cert: identity.certB64, privateKey: identity.keyB64 }),
    );

    assert.equal(id.mspId, 'Org1MSP');
    assert.equal(Buffer.from(id.credentials).toString('utf8'), identity.certPem);

    // fabric-gateway signers take a digest (SHA-256 for P-256) and return a DER signature.
    const message = Buffer.from('hello fabric');
    const signature = await signer(crypto.createHash('sha256').update(message).digest());
    assert.ok(crypto.verify('sha256', message, identity.publicKey, signature), 'signature must verify');
  });

  test('reads cert and key from files', async (t) => {
    const identity = createIdentity();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nr-fabric-id-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const certPath = path.join(dir, 'cert.pem');
    const keyPath = path.join(dir, 'key.pem');
    await fs.writeFile(certPath, identity.certPem);
    await fs.writeFile(keyPath, identity.keyPem);

    const { identity: id, signer } = await newIdentity(
      identityConfig(identity, { certType: 'files', certPath, privateKeyPath: keyPath }),
    );
    assert.equal(Buffer.from(id.credentials).toString('utf8'), identity.certPem);
    const signature = await signer(crypto.createHash('sha256').update('x').digest());
    assert.ok(crypto.verify('sha256', Buffer.from('x'), identity.publicKey, signature));
  });

  test('rejects embedded certs that are not valid', async () => {
    const identity = createIdentity();
    await assert.rejects(
      newIdentity(identityConfig(identity, { certType: 'embeded', cert: identity.certB64, privateKey: 'bm90LWEta2V5' })),
      /Unable to build identity from embeded cert/,
    );
  });

  test('rejects unknown cert types', async () => {
    const identity = createIdentity();
    await assert.rejects(newIdentity(identityConfig(identity, { certType: 'hsm' })), /Not implemented/);
  });
});

describe('getTransactionName', () => {
  test('payload.transactionName wins over payload.transaction.name and config', () => {
    assert.equal(getTransactionName('Config', { transactionName: 'Payload', transaction: { name: 'Nested' } }), 'Payload');
  });
  test('falls back to payload.transaction.name, then config', () => {
    assert.equal(getTransactionName('Config', { transaction: { name: 'Nested' } }), 'Nested');
    assert.equal(getTransactionName('Config', {}), 'Config');
  });
  test('throws when no name is available', () => {
    assert.throws(() => getTransactionName('', {}), /Transaction name not defined/);
  });
});

test('assertDefined returns the value and throws on undefined', () => {
  assert.equal(assertDefined(0, 'x'), 0);
  assert.throws(() => assertDefined(undefined, 'Missing thing'), /Missing thing/);
});

describe('decoders', () => {
  test('generic decoder returns UTF-8 text', () => {
    assert.equal(buildGenericDecoder()(Buffer.from('{"a":1}')), '{"a":1}');
  });

  test('channel info decoder reads BlockchainInfo', () => {
    const hash = crypto.randomBytes(32);
    const info = buildBlockchainInfo({ height: 42, currentBlockHash: hash });
    const decoded = JSON.parse(buildChannelInfoDecoder()(info.serializeBinary()));
    assert.deepEqual(decoded, { height: 42, lastBlockHash: hash.toString('base64') });
  });

  test('block decoder parses transactions, validity and write sets', () => {
    const block = buildBlock({
      number: 3,
      channel: 'mychannel',
      transactions: [
        { txId: 'tx-a', writes: [{ key: 'asset1', value: { color: 'blue' } }, { key: 'asset2', isDelete: true }, { key: 'note', value: 'plain text' }] },
        { txId: 'tx-b', valid: false, writes: [{ key: 'namespaces/fields/basic/Sequence', value: 'ignored' }] },
      ],
    });

    const model = JSON.parse(buildBlockDecoder('mychannel')(block.serializeBinary()));
    assert.equal(model.blockNumber, 3);
    assert.equal(model.channelId, 'mychannel');
    assert.equal(model.blockHash, crypto.createHash('sha256').update('block-3').digest('base64'));
    assert.equal(model.transactions.length, 2);

    const [txA, txB] = model.transactions;
    assert.equal(txA.transactionId, 'tx-a');
    assert.equal(txA.isValid, true);
    assert.deepEqual(txA.rawData[0], { rwIndex: 0, key: 'asset1', data: { color: 'blue' } });
    assert.equal(txA.rawData[1].key, 'asset2');
    assert.equal(txA.rawData[1].isDelete, true);
    assert.equal(txA.rawData[1].data, undefined);
    assert.equal(txA.rawData[2].data, 'plain text', 'non-JSON values are returned as text');

    assert.equal(txB.transactionId, 'tx-b');
    assert.equal(txB.isValid, false);
    assert.equal(txB.rawData[0].isChaincodeOperation, true);
    assert.equal(txB.rawData[0].data, undefined);
  });

  test('block model accepts a Block instance as well as bytes', () => {
    const block = buildBlock({ number: 1, channel: 'ch', transactions: [{ txId: 't1', writes: [] }] });
    assert.equal(buildBlockEventModel(block, 'ch').transactions[0].transactionId, 't1');
  });
});
