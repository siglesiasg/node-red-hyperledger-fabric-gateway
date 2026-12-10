'use strict';

// Builders for Fabric protobuf structures used by the tests.
// They produce the same wire format a real peer would, so the code under test
// goes through @hyperledger/fabric-protos and @hyperledger/fabric-gateway for real.

const crypto = require('node:crypto');
const { common, ledger, msp, peer } = require('@hyperledger/fabric-protos');

/** New P-256 identity, with cert/key encoded the way the fabric-identity node expects (base64 of PEM). */
function createIdentity(mspId = 'Org1MSP') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  // The client never parses the certificate, so a public key PEM is enough for an offline peer.
  const certPem = publicKey.export({ type: 'spki', format: 'pem' });
  return {
    mspId,
    publicKey,
    certPem,
    keyPem,
    certB64: Buffer.from(certPem).toString('base64'),
    keyB64: Buffer.from(keyPem).toString('base64'),
  };
}

function toBytes(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
}

/**
 * Endorser transaction envelope.
 * @param {object} opts
 * @param {string} opts.channel
 * @param {string} opts.txId
 * @param {Array<{key: string, value?: unknown, isDelete?: boolean}>} [opts.writes]
 * @param {unknown} [opts.result] chaincode response payload
 */
function buildTransactionEnvelope({ channel, txId, writes = [], result = '', mspId = 'Org1MSP', namespace = 'basic' }) {
  const kvWrites = writes.map((write) => {
    const kvWrite = new ledger.rwset.kvrwset.KVWrite();
    kvWrite.setKey(write.key);
    if (write.isDelete) {
      kvWrite.setIsDelete(true);
    } else {
      kvWrite.setValue(toBytes(write.value));
    }
    return kvWrite;
  });
  const kvRwSet = new ledger.rwset.kvrwset.KVRWSet();
  kvRwSet.setWritesList(kvWrites);

  const nsRwSet = new ledger.rwset.NsReadWriteSet();
  nsRwSet.setNamespace(namespace);
  nsRwSet.setRwset(kvRwSet.serializeBinary());

  const txRwSet = new ledger.rwset.TxReadWriteSet();
  txRwSet.setDataModel(ledger.rwset.TxReadWriteSet.DataModel.KV);
  txRwSet.setNsRwsetList([nsRwSet]);

  const response = new peer.Response();
  response.setStatus(200);
  response.setPayload(toBytes(result));

  const chaincodeAction = new peer.ChaincodeAction();
  chaincodeAction.setResults(txRwSet.serializeBinary());
  chaincodeAction.setResponse(response);

  const responsePayload = new peer.ProposalResponsePayload();
  responsePayload.setExtension$(chaincodeAction.serializeBinary());

  const endorsedAction = new peer.ChaincodeEndorsedAction();
  endorsedAction.setProposalResponsePayload(responsePayload.serializeBinary());

  const actionPayload = new peer.ChaincodeActionPayload();
  actionPayload.setAction(endorsedAction);

  const transactionAction = new peer.TransactionAction();
  transactionAction.setPayload(actionPayload.serializeBinary());

  const transaction = new peer.Transaction();
  transaction.setActionsList([transactionAction]);

  const channelHeader = new common.ChannelHeader();
  channelHeader.setType(common.HeaderType.ENDORSER_TRANSACTION);
  channelHeader.setChannelId(channel);
  channelHeader.setTxId(txId);

  const creator = new msp.SerializedIdentity();
  creator.setMspid(mspId);
  creator.setIdBytes(Buffer.from('creator-cert'));

  const signatureHeader = new common.SignatureHeader();
  signatureHeader.setCreator(creator.serializeBinary());

  const header = new common.Header();
  header.setChannelHeader(channelHeader.serializeBinary());
  header.setSignatureHeader(signatureHeader.serializeBinary());

  const payload = new common.Payload();
  payload.setHeader(header);
  payload.setData(transaction.serializeBinary());

  const envelope = new common.Envelope();
  envelope.setPayload(payload.serializeBinary());
  return envelope;
}

/**
 * Block with endorser transactions.
 * @param {object} opts
 * @param {number} opts.number
 * @param {string} opts.channel
 * @param {Array<{txId: string, valid?: boolean, writes?: Array}>} opts.transactions
 */
function buildBlock({ number, channel, transactions }) {
  const header = new common.BlockHeader();
  header.setNumber(number);
  header.setDataHash(crypto.createHash('sha256').update(`block-${number}`).digest());

  const data = new common.BlockData();
  data.setDataList(transactions.map((tx) => buildTransactionEnvelope({ channel, ...tx }).serializeBinary()));

  const validationCodes = Uint8Array.from(
    transactions.map((tx) => (tx.valid === false ? peer.TxValidationCode.MVCC_READ_CONFLICT : peer.TxValidationCode.VALID)),
  );
  const metadataList = [];
  metadataList[common.BlockMetadataIndex.SIGNATURES] = new Uint8Array();
  metadataList[common.BlockMetadataIndex.LAST_CONFIG] = new Uint8Array();
  metadataList[common.BlockMetadataIndex.TRANSACTIONS_FILTER] = validationCodes;
  metadataList[common.BlockMetadataIndex.ORDERER] = new Uint8Array();
  const metadata = new common.BlockMetadata();
  metadata.setMetadataList(metadataList);

  const block = new common.Block();
  block.setHeader(header);
  block.setData(data);
  block.setMetadata(metadata);
  return block;
}

function buildBlockchainInfo({ height, currentBlockHash }) {
  const info = new common.BlockchainInfo();
  info.setHeight(height);
  info.setCurrentblockhash(currentBlockHash);
  return info;
}

module.exports = {
  createIdentity,
  buildTransactionEnvelope,
  buildBlock,
  buildBlockchainInfo,
};
