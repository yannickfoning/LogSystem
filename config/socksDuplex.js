import { Duplex } from 'node:stream';
import net from 'node:net';

const SOCKS_VERSION = 5;
const NO_AUTH = 0;
const CONNECT = 1;

function makeConnectRequest(host, port) {
  const portBuffer = Buffer.alloc(2);
  portBuffer.writeUInt16BE(port);

  if (net.isIPv4(host)) {
    const address = Buffer.from(host.split('.').map(Number));
    return Buffer.concat([
      Buffer.from([SOCKS_VERSION, CONNECT, 0, 1]),
      address,
      portBuffer
    ]);
  }

  if (net.isIPv6(host)) {
    throw new Error('SOCKS5 DB connections require an IPv4 address or hostname');
  }

  const hostname = Buffer.from(host, 'utf8');
  if (hostname.length === 0 || hostname.length > 255) {
    throw new Error('SOCKS5 destination hostname must be between 1 and 255 bytes');
  }

  return Buffer.concat([
    Buffer.from([SOCKS_VERSION, CONNECT, 0, 3, hostname.length]),
    hostname,
    portBuffer
  ]);
}

function socksReplyLength(buffer) {
  if (buffer.length < 4) return null;

  switch (buffer[3]) {
    case 1:
      return 10;
    case 3:
      return buffer.length >= 5 ? 7 + buffer[4] : null;
    case 4:
      return 22;
    default:
      throw new Error(`SOCKS5 proxy returned unknown address type: ${buffer[3]}`);
  }
}

/**
 * A synchronously returned Duplex for mysql2's stream-factory contract.
 * It connects to Tailscale's local SOCKS5 proxy and buffers early writes
 * until the SOCKS handshake has completed.
 */
export default class DeferredSocksStream extends Duplex {
  constructor({ proxy, destination, timeoutMs = 30000 }) {
    super({ allowHalfOpen: false });

    if (!proxy?.host || !Number.isInteger(proxy.port)) {
      throw new TypeError('A SOCKS proxy host and integer port are required');
    }
    if (!destination?.host || !Number.isInteger(destination.port)) {
      throw new TypeError('A destination host and integer port are required');
    }

    this.proxySocket = null;
    this.handshakeState = 'method';
    this.handshakeBuffer = Buffer.alloc(0);
    this.pendingWrites = [];
    this.pendingFinal = null;

    this.connectionTimer = setTimeout(() => {
      this.destroy(new Error(`SOCKS5 connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    this.connectionTimer.unref?.();

    this.proxySocket = net.connect(proxy.port, proxy.host);
    this.proxySocket.setNoDelay(true);
    this.proxySocket.on('connect', () => {
      if (!this.destroyed) this.proxySocket.write(Buffer.from([SOCKS_VERSION, 1, NO_AUTH]));
    });
    this.proxySocket.on('data', (chunk) => this.handleProxyData(chunk, destination));
    this.proxySocket.on('end', () => this.push(null));
    this.proxySocket.on('error', (error) => this.destroy(error));
    this.proxySocket.on('close', () => {
      if (!this.destroyed) {
        if (!this.readableEnded) this.push(null);
        this.destroy();
      }
    });
  }

  handleProxyData(chunk, destination) {
    if (this.handshakeState === 'established') {
      if (!this.push(chunk)) this.proxySocket.pause();
      return;
    }

    this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);

    try {
      if (this.handshakeState === 'method') {
        if (this.handshakeBuffer.length < 2) return;

        const version = this.handshakeBuffer[0];
        const method = this.handshakeBuffer[1];
        this.handshakeBuffer = this.handshakeBuffer.subarray(2);

        if (version !== SOCKS_VERSION || method !== NO_AUTH) {
          throw new Error('SOCKS5 proxy did not accept unauthenticated connections');
        }

        this.handshakeState = 'connect';
        this.proxySocket.write(makeConnectRequest(destination.host, destination.port));
      }

      if (this.handshakeState === 'connect') {
        const replyLength = socksReplyLength(this.handshakeBuffer);
        if (replyLength === null || this.handshakeBuffer.length < replyLength) return;

        const version = this.handshakeBuffer[0];
        const result = this.handshakeBuffer[1];
        const remainder = this.handshakeBuffer.subarray(replyLength);
        this.handshakeBuffer = Buffer.alloc(0);

        if (version !== SOCKS_VERSION || result !== 0) {
          throw new Error(`SOCKS5 CONNECT failed with reply code ${result}`);
        }

        this.handshakeState = 'established';
        clearTimeout(this.connectionTimer);
        this.flushPendingWrites();
        if (remainder.length > 0 && !this.push(remainder)) this.proxySocket.pause();
      }
    } catch (error) {
      this.destroy(error);
    }
  }

  flushPendingWrites() {
    const writes = this.pendingWrites;
    this.pendingWrites = [];

    for (const { chunk, encoding, callback } of writes) {
      this.proxySocket.write(chunk, encoding, callback);
    }

    if (this.pendingFinal) {
      const callback = this.pendingFinal;
      this.pendingFinal = null;
      this.proxySocket.end(callback);
    }
  }

  _read() {
    this.proxySocket?.resume();
  }

  _write(chunk, encoding, callback) {
    if (this.destroyed) {
      callback(new Error('SOCKS5 stream is closed'));
    } else if (this.handshakeState === 'established') {
      this.proxySocket.write(chunk, encoding, callback);
    } else {
      this.pendingWrites.push({ chunk, encoding, callback });
    }
  }

  _final(callback) {
    if (this.handshakeState === 'established') {
      this.proxySocket.end(callback);
    } else {
      this.pendingFinal = callback;
    }
  }

  _destroy(error, callback) {
    clearTimeout(this.connectionTimer);

    const pendingError = error || new Error('SOCKS5 stream closed before connection completed');
    for (const { callback: writeCallback } of this.pendingWrites) {
      writeCallback(pendingError);
    }
    this.pendingWrites = [];

    if (this.pendingFinal) {
      this.pendingFinal(pendingError);
      this.pendingFinal = null;
    }

    this.proxySocket?.destroy();
    callback(error);
  }
}
