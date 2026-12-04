// 零依赖本机 RFC 6455 WebSocket 服务端：严格只监听 127.0.0.1，拒绝带 Origin 头的跨站网页握手。
import crypto from 'node:crypto';
import http from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INCOMING_FRAME_BYTES = 64 * 1024;
const MAX_CLIENTS = 16;

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createWsClient(socket, { onMessage, onClose }) {
  let recvBuf = Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks = [];
  let fragBytes = 0;

  const client = {
    socket,
    alive: true,
    sendText(text) {
      if (closed || socket.destroyed || !socket.writable) return false;
      try {
        socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
        return true;
      } catch {
        return false;
      }
    },
    sendJson(obj) {
      return client.sendText(JSON.stringify(obj));
    },
    ping() {
      if (closed || socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
      } catch {}
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      try {
        if (!socket.destroyed && socket.writable) {
          const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
          const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeFrame(0x8, payload));
        }
      } catch {}
      try {
        socket.end();
      } catch {}
      onClose(client);
    },
  };

  function handleCompleteMessage(opcode, payload) {
    if (opcode === 0x1) {
      onMessage(client, payload.toString('utf8'));
    } else if (opcode === 0x8) {
      client.close(1000);
    } else if (opcode === 0x9) {
      if (!closed && !socket.destroyed && socket.writable) {
        try {
          socket.write(encodeFrame(0xa, payload));
        } catch {}
      }
    } else if (opcode === 0xa) {
      client.alive = true;
    }
  }

  function drainBuffer() {
    while (recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // RFC 6455: 客户端发来的帧必须带掩码
      if (!masked) {
        client.close(1002, 'Mask required');
        return;
      }

      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_INCOMING_FRAME_BYTES)) {
          client.close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_INCOMING_FRAME_BYTES) {
        client.close(1009, 'Frame too large');
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (recvBuf.length < frameSize) return;

      const maskKey = recvBuf.subarray(offset, offset + 4);
      const maskedData = recvBuf.subarray(offset + 4, frameSize);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedData[i] ^ maskKey[i & 3];
      }
      recvBuf = recvBuf.subarray(frameSize);
      client.alive = true;

      // 控制帧（close/ping/pong）不参与分片重组
      if ((opcode & 0x08) !== 0) {
        handleCompleteMessage(opcode, payload);
        continue;
      }

      if (opcode !== 0x0) {
        fragOpcode = opcode;
        fragChunks = [payload];
        fragBytes = payload.length;
      } else {
        if (!fragOpcode) {
          client.close(1002, 'Unexpected continuation');
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_INCOMING_FRAME_BYTES) {
          client.close(1009, 'Message too large');
          return;
        }
        fragChunks.push(payload);
      }

      if (fin) {
        const merged = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
        const op = fragOpcode;
        fragOpcode = 0;
        fragChunks = [];
        fragBytes = 0;
        handleCompleteMessage(op, merged);
      }
    }
  }

  socket.on('data', (chunk) => {
    if (closed) return;
    recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
    if (recvBuf.length > MAX_INCOMING_FRAME_BYTES * 2) {
      client.close(1009, 'Buffer overflow');
      return;
    }
    drainBuffer();
  });

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      onClose(client);
    }
  });

  socket.on('error', () => {
    if (!closed) {
      closed = true;
      onClose(client);
    }
  });

  return client;
}

export function createLocalWsServer({ port, token = '', onConnect, onMessage, onDisconnect, logger }) {
  const clients = new Set();
  let heartbeatTimer = null;

  const server = http.createServer((req, res) => {
    // 仅提供一个轻量健康探测（同样拒绝跨站 Origin）
    if (req.headers.origin) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'dreamisle-link',
          protocol: 1,
          clients: clients.size,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const reject = (statusLine) => {
      try {
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
      } catch {}
      socket.destroy();
    };

    // 防止本机浏览器网页通过跨站 WebSocket 劫持播放器（Java/原生客户端不带 Origin 头）
    if (req.headers.origin) {
      reject('403 Forbidden');
      return;
    }

    if (clients.size >= MAX_CLIENTS) {
      reject('503 Service Unavailable');
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgradeHeader !== 'websocket' || !wsKey) {
      reject('400 Bad Request');
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      reject('400 Bad Request');
      return;
    }

    if (token) {
      const provided =
        String(req.headers['x-dreamisle-token'] || '').trim() ||
        String(reqUrl.searchParams.get('token') || '').trim();
      if (provided !== token) {
        reject('401 Unauthorized');
        return;
      }
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(wsKey + WS_GUID)
      .digest('base64');

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
        '\r\n'
    );

    const client = createWsClient(socket, {
      onMessage: (c, text) => onMessage?.(c, text),
      onClose: (c) => {
        if (clients.delete(c)) {
          onDisconnect?.(c, clients.size);
        }
      },
    });
    clients.add(client);
    onConnect?.(client, clients.size);
  });

  return {
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          heartbeatTimer = setInterval(() => {
            for (const c of clients) {
              if (!c.alive) {
                c.close(1001, 'Heartbeat timeout');
                continue;
              }
              c.alive = false;
              c.ping();
            }
          }, 15000);
          heartbeatTimer.unref?.();
          resolve(server.address());
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
    },
    broadcast(obj) {
      if (clients.size === 0) return;
      const text = JSON.stringify(obj);
      for (const c of clients) {
        c.sendText(text);
      }
    },
    clientCount() {
      return clients.size;
    },
    async stop() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const c of [...clients]) {
        c.close(1001, 'Server stopping');
      }
      clients.clear();
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      logger?.info?.(`Local WebSocket bridge stopped (port ${port})`);
    },
  };
}
