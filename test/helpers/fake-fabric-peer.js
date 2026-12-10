'use strict';

// In-process stand-in for a Gateway-enabled Fabric peer.
// It implements the gateway.Gateway and protos.Deliver gRPC services that
// @hyperledger/fabric-gateway calls, checks every client signature against the
// test identity, and records what it received so tests can assert on it.

const crypto = require('node:crypto');
const grpc = require('@grpc/grpc-js');
const { common, gateway, msp, orderer, peer } = require('@hyperledger/fabric-protos');
const { buildTransactionEnvelope } = require('./fabric-fixtures');

function decodeSignedProposal(signedProposal) {
  const proposalBytes = signedProposal.getProposalBytes_asU8();
  const proposal = peer.Proposal.deserializeBinary(proposalBytes);
  const header = common.Header.deserializeBinary(proposal.getHeader_asU8());
  const channelHeader = common.ChannelHeader.deserializeBinary(header.getChannelHeader_asU8());
  const signatureHeader = common.SignatureHeader.deserializeBinary(header.getSignatureHeader_asU8());
  const creator = msp.SerializedIdentity.deserializeBinary(signatureHeader.getCreator_asU8());
  const proposalPayload = peer.ChaincodeProposalPayload.deserializeBinary(proposal.getPayload_asU8());
  const spec = peer.ChaincodeInvocationSpec.deserializeBinary(proposalPayload.getInput_asU8()).getChaincodeSpec();
  const [fn, ...args] = spec.getInput().getArgsList_asU8().map((arg) => Buffer.from(arg).toString('utf8'));

  return {
    proposalBytes,
    signature: signedProposal.getSignature_asU8(),
    channel: channelHeader.getChannelId(),
    txId: channelHeader.getTxId(),
    mspId: creator.getMspid(),
    chaincode: spec.getChaincodeId().getName(),
    fn,
    args,
  };
}

/** First block number requested by a deliver (block events) seek envelope. */
function seekStartBlock(envelope) {
  const payload = common.Payload.deserializeBinary(envelope.getPayload_asU8());
  const seekInfo = orderer.SeekInfo.deserializeBinary(payload.getData_asU8());
  const start = seekInfo.getStart();
  return start && start.hasSpecified() ? Number(start.getSpecified().getNumber()) : 0;
}

function grpcError(code, details) {
  return Object.assign(new Error(details), { code, details });
}

/**
 * @param {object} opts
 * @param {import('node:crypto').KeyObject} opts.publicKey key that must have signed every request
 * @param {(call: {channel: string, chaincode: string, fn: string, args: string[]}) => unknown} [opts.onEvaluate]
 * @param {(call: {channel: string, chaincode: string, fn: string, args: string[]}) => unknown} [opts.onEndorse]
 * @param {() => Array} [opts.blocks] blocks streamed to block event listeners
 */
async function startFakePeer({ publicKey, onEvaluate = () => '', onEndorse = () => '', blocks = () => [] }) {
  const calls = [];
  const signatureFailures = [];

  function verify(kind, bytes, signature) {
    if (!crypto.verify('sha256', bytes, publicKey, signature)) {
      signatureFailures.push(kind);
      throw grpcError(grpc.status.UNAUTHENTICATED, `${kind}: invalid signature`);
    }
  }

  function respond(callback, fn) {
    try {
      callback(null, fn());
    } catch (err) {
      callback(err.code !== undefined ? err : grpcError(grpc.status.UNKNOWN, String(err.message || err)));
    }
  }

  const server = new grpc.Server();

  server.addService(gateway.GatewayService, {
    evaluate(call, callback) {
      respond(callback, () => {
        const proposal = decodeSignedProposal(call.request.getProposedTransaction());
        verify('evaluate', proposal.proposalBytes, proposal.signature);
        calls.push({ type: 'evaluate', ...proposal });

        const response = new peer.Response();
        response.setStatus(200);
        response.setPayload(toBytes(onEvaluate(proposal)));
        const evaluateResponse = new gateway.EvaluateResponse();
        evaluateResponse.setResult(response);
        return evaluateResponse;
      });
    },

    endorse(call, callback) {
      respond(callback, () => {
        const proposal = decodeSignedProposal(call.request.getProposedTransaction());
        verify('endorse', proposal.proposalBytes, proposal.signature);
        calls.push({ type: 'endorse', ...proposal });

        const endorseResponse = new gateway.EndorseResponse();
        endorseResponse.setPreparedTransaction(
          buildTransactionEnvelope({ channel: proposal.channel, txId: proposal.txId, result: onEndorse(proposal) }),
        );
        return endorseResponse;
      });
    },

    submit(call, callback) {
      respond(callback, () => {
        const envelope = call.request.getPreparedTransaction();
        verify('submit', envelope.getPayload_asU8(), envelope.getSignature_asU8());
        calls.push({ type: 'submit', txId: call.request.getTransactionId(), channel: call.request.getChannelId() });
        return new gateway.SubmitResponse();
      });
    },

    commitStatus(call, callback) {
      respond(callback, () => {
        verify('commitStatus', call.request.getRequest_asU8(), call.request.getSignature_asU8());
        const request = gateway.CommitStatusRequest.deserializeBinary(call.request.getRequest_asU8());
        calls.push({ type: 'commitStatus', txId: request.getTransactionId() });
        const response = new gateway.CommitStatusResponse();
        response.setResult(peer.TxValidationCode.VALID);
        response.setBlockNumber(7);
        return response;
      });
    },

    chaincodeEvents(call) {
      call.emit('error', grpcError(grpc.status.UNIMPLEMENTED, 'not implemented in fake peer'));
    },
  });

  function deliverHandler(call) {
    call.on('data', (envelope) => {
      try {
        verify('deliver', envelope.getPayload_asU8(), envelope.getSignature_asU8());
      } catch (err) {
        call.emit('error', err);
        return;
      }
      const startBlock = seekStartBlock(envelope);
      calls.push({ type: 'deliver', startBlock });
      // Like a peer, stream from the requested block onwards.
      for (const block of blocks().filter((b) => Number(b.getHeader().getNumber()) >= startBlock)) {
        const response = new peer.DeliverResponse();
        response.setBlock(block);
        call.write(response);
      }
      // Keep the stream open, like a peer waiting for new blocks.
    });
    call.on('end', () => call.end());
    call.on('error', () => undefined);
  }

  server.addService(peer.DeliverService, {
    deliver: deliverHandler,
    deliverWithPrivateData: deliverHandler,
    deliverFiltered: deliverHandler,
  });

  const port = await new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
      err ? reject(err) : resolve(boundPort),
    );
  });

  return {
    url: `127.0.0.1:${port}`,
    calls,
    signatureFailures,
    // Block event streams never end on their own, so close them instead of waiting.
    stop: async () => server.forceShutdown(),
  };
}

function toBytes(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value && typeof value.serializeBinary === 'function') {
    return value.serializeBinary();
  }
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
}

module.exports = { startFakePeer };
