'use strict';
const { timingSafeEqual } = require('node:crypto');

const frameSize = 84;

function readGrant(frame, expected) {
  if (!Buffer.isBuffer(frame) || frame.length !== frameSize ||
      !frame.subarray(0, 4).equals(Buffer.from('LG18')) ||
      !timingSafeEqual(frame.subarray(52), expected) ||
      frame.subarray(4, 20).every(byte => byte === 0)) return null;
  const key = frame.subarray(20, 52);
  if ([0, 0x11, 0x33, 0x44].some(fixture => key.every(byte => byte === fixture))) return null;
  return { requestId: frame.subarray(4, 20).toString('hex'), key: Buffer.from(key) };
}

// Private stdin pipe only, one exact frame ending at EOF. A failed, partial,
// extra or timed-out input never arms. Clear our chunks and assembled memory.
function readPrivateFrame(stream, timeoutMs) {
  return new Promise((resolve, reject) => {
    const buffer = Buffer.alloc(frameSize);
    let used = 0, closed = false;
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(valid) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      stream.off('data', data).off('end', end).off('error', error).off('close', error);
      stream.pause();
      if (valid) resolve(buffer);
      else {
        buffer.fill(0);
        reject(Error('lab_private_input_rejected'));
      }
    }
    function data(chunk) {
      const valid = Buffer.isBuffer(chunk) && used + chunk.length <= frameSize;
      if (valid) {
        chunk.copy(buffer, used);
        used += chunk.length;
      }
      if (Buffer.isBuffer(chunk)) chunk.fill(0);
      if (!valid) finish(false);
    }
    function end() { finish(used === frameSize); }
    function error() { finish(false); }
    stream.on('data', data).once('end', end).once('error', error).once('close', error);
    stream.resume();
  });
}

module.exports = { readGrant, readPrivateFrame };
