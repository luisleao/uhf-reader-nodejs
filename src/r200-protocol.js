'use strict';

const FRAME_HEADER = 0xaa;
const FRAME_END = 0xdd;

const FrameType = Object.freeze({
  COMMAND: 0x00,
  RESPONSE: 0x01,
  NOTIFICATION: 0x02,
});

const Command = Object.freeze({
  GET_MODULE_INFO: 0x03,
  SINGLE_POLL: 0x22,
  MULTIPLE_POLL: 0x27,
  STOP_MULTIPLE_POLL: 0x28,
  SET_SELECT_PARAMETER: 0x0c,
  SET_SEND_SELECT: 0x12,
  READ_LABEL: 0x39,
  WRITE_LABEL: 0x49,
  EXECUTION_FAILURE: 0xff,
});

const MemoryBank = Object.freeze({
  RESERVED: 0x00,
  EPC: 0x01,
  TID: 0x02,
  USER: 0x03,
});

const ErrorCode = Object.freeze({
  0x09: 'Read failed',
  0x10: 'Write failed',
  0x12: 'Kill failed',
  0x13: 'Lock failed',
  0x14: 'BlockPermlock failed',
  0x15: 'Inventory failed or no tag returned',
  0x16: 'Access failed',
  0x17: 'Command code error',
  0x1a: 'NXP ChangeConfig failed',
  0x1b: 'NXP Change EAS failed',
  0x1d: 'NXP EAS Alarm failed',
  0x20: 'FHSS failed',
  0x2a: 'NXP ReadProtect failed',
  0x2b: 'NXP Reset ReadProtect failed',
  0x2e: 'Impinj Monza QT failed',
});

const TagErrorCode = Object.freeze({
  0x00: 'Other tag error',
  0x03: 'Memory overrun: bank/address/length is not supported by this tag',
  0x04: 'Memory locked',
  0x0b: 'Insufficient tag power',
  0x0f: 'Non-specific tag error',
});

const OperationErrorPrefix = Object.freeze({
  0xa0: 'Read error',
  0xb0: 'Write error',
  0xc0: 'Lock error',
  0xd0: 'Kill error',
  0xe0: 'Special command or BlockPermlock error',
});

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) {
    return bytes;
  }

  return Buffer.from(bytes || []);
}

function byteToHex(byte) {
  return byte.toString(16).padStart(2, '0').toUpperCase();
}

function bufferToHex(buffer) {
  return Buffer.from(buffer).toString('hex').toUpperCase();
}

function hexToBuffer(value, label = 'hex value') {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }

  if (Array.isArray(value)) {
    return Buffer.from(value);
  }

  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a hex string or Buffer`);
  }

  const normalized = value.replace(/^0x/i, '').replace(/\s+/g, '');

  if (normalized.length === 0 || normalized.length % 2 !== 0 || /[^0-9a-f]/i.test(normalized)) {
    throw new Error(`${label} must contain an even number of hexadecimal characters`);
  }

  return Buffer.from(normalized, 'hex');
}

function uint16ToBytes(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${label} must be an integer from 0 to 65535`);
  }

  return [value >> 8, value & 0xff];
}

function accessPasswordToBuffer(accessPassword = 0x00000000) {
  if (Buffer.isBuffer(accessPassword)) {
    if (accessPassword.length !== 4) {
      throw new RangeError('Access password Buffer must be exactly 4 bytes');
    }

    return Buffer.from(accessPassword);
  }

  if (typeof accessPassword === 'string') {
    const buffer = hexToBuffer(accessPassword, 'access password');

    if (buffer.length !== 4) {
      throw new RangeError('Access password hex string must be exactly 4 bytes');
    }

    return buffer;
  }

  if (!Number.isInteger(accessPassword) || accessPassword < 0 || accessPassword > 0xffffffff) {
    throw new RangeError('Access password must be a 32-bit unsigned integer, 4-byte Buffer, or 8-char hex string');
  }

  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(accessPassword >>> 0, 0);
  return buffer;
}

function normalizeMemoryBank(memoryBank) {
  if (typeof memoryBank === 'number') {
    if (!Object.values(MemoryBank).includes(memoryBank)) {
      throw new RangeError(`Unknown memory bank 0x${byteToHex(memoryBank)}`);
    }

    return memoryBank;
  }

  if (typeof memoryBank !== 'string') {
    throw new TypeError('Memory bank must be a number or one of: reserved, epc, tid, user');
  }

  const normalized = memoryBank.trim().toUpperCase();
  const value = MemoryBank[normalized];

  if (value === undefined) {
    throw new RangeError(`Unknown memory bank "${memoryBank}"`);
  }

  return value;
}

function checksumFor(type, command, params = []) {
  const payload = toBuffer(params);
  const paramLength = payload.length;
  let sum = type + command + (paramLength >> 8) + (paramLength & 0xff);

  for (const byte of payload) {
    sum += byte;
  }

  return sum & 0xff;
}

function buildFrame(type, command, params = []) {
  const payload = toBuffer(params);

  if (payload.length > 0xffff) {
    throw new RangeError('R200 frame parameter length exceeds 65535 bytes');
  }

  const frame = Buffer.alloc(payload.length + 7);
  frame[0] = FRAME_HEADER;
  frame[1] = type;
  frame[2] = command;
  frame[3] = payload.length >> 8;
  frame[4] = payload.length & 0xff;
  payload.copy(frame, 5);
  frame[5 + payload.length] = checksumFor(type, command, payload);
  frame[6 + payload.length] = FRAME_END;

  return frame;
}

function buildSinglePollCommand() {
  return buildFrame(FrameType.COMMAND, Command.SINGLE_POLL);
}

function buildMultiplePollCommand(count = 0xffff) {
  if (!Number.isInteger(count) || count < 0 || count > 0xffff) {
    throw new RangeError('Multiple poll count must be an integer from 0 to 65535');
  }

  return buildFrame(FrameType.COMMAND, Command.MULTIPLE_POLL, [
    0x22,
    count >> 8,
    count & 0xff,
  ]);
}

function buildStopMultiplePollCommand() {
  return buildFrame(FrameType.COMMAND, Command.STOP_MULTIPLE_POLL);
}

function buildSetSelectByEpcCommand(epc) {
  const epcBytes = hexToBuffer(epc, 'EPC');

  if (epcBytes.length > 31) {
    throw new RangeError('EPC Select mask cannot exceed 31 bytes because MaskLen is one byte');
  }

  return buildFrame(FrameType.COMMAND, Command.SET_SELECT_PARAMETER, [
    0x01,
    0x00,
    0x00,
    0x00,
    0x20,
    epcBytes.length * 8,
    0x00,
    ...epcBytes,
  ]);
}

function buildSetSelectModeCommand(mode = 0x02) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 2) {
    throw new RangeError('Select mode must be 0, 1, or 2');
  }

  return buildFrame(FrameType.COMMAND, Command.SET_SEND_SELECT, [mode]);
}

function buildReadMemoryCommand({
  accessPassword = 0x00000000,
  memoryBank = MemoryBank.USER,
  startAddress = 0,
  wordCount = 1,
} = {}) {
  const password = accessPasswordToBuffer(accessPassword);
  const bank = normalizeMemoryBank(memoryBank);

  return buildFrame(FrameType.COMMAND, Command.READ_LABEL, [
    ...password,
    bank,
    ...uint16ToBytes(startAddress, 'Start address'),
    ...uint16ToBytes(wordCount, 'Word count'),
  ]);
}

function buildWriteMemoryCommand({
  accessPassword = 0x00000000,
  memoryBank = MemoryBank.USER,
  startAddress = 0,
  data,
} = {}) {
  const bytes = hexToBuffer(data, 'write data');

  if (bytes.length === 0) {
    throw new RangeError('Write data cannot be empty');
  }

  if (bytes.length % 2 !== 0) {
    throw new RangeError('Write data length must be even because R200 writes 16-bit words');
  }

  if (bytes.length > 64) {
    throw new RangeError('Write data cannot exceed 64 bytes (32 words) per R200 command');
  }

  const password = accessPasswordToBuffer(accessPassword);
  const bank = normalizeMemoryBank(memoryBank);
  const wordCount = bytes.length / 2;

  return buildFrame(FrameType.COMMAND, Command.WRITE_LABEL, [
    ...password,
    bank,
    ...uint16ToBytes(startAddress, 'Start address'),
    ...uint16ToBytes(wordCount, 'Word count'),
    ...bytes,
  ]);
}

function parseFrame(frame) {
  const buffer = toBuffer(frame);

  if (buffer.length < 7) {
    throw new Error('Frame is too short');
  }

  if (buffer[0] !== FRAME_HEADER) {
    throw new Error(`Invalid frame header 0x${byteToHex(buffer[0])}`);
  }

  const paramLength = (buffer[3] << 8) | buffer[4];
  const expectedLength = paramLength + 7;

  if (buffer.length !== expectedLength) {
    throw new Error(`Invalid frame length: expected ${expectedLength}, got ${buffer.length}`);
  }

  if (buffer[expectedLength - 1] !== FRAME_END) {
    throw new Error(`Invalid frame end 0x${byteToHex(buffer[expectedLength - 1])}`);
  }

  const params = buffer.subarray(5, 5 + paramLength);
  const expectedChecksum = checksumFor(buffer[1], buffer[2], params);
  const checksum = buffer[5 + paramLength];

  return {
    raw: Buffer.from(buffer),
    type: buffer[1],
    command: buffer[2],
    paramLength,
    params: Buffer.from(params),
    checksum,
    expectedChecksum,
    checksumValid: checksum === expectedChecksum,
  };
}

function parseInventoryFrame(frame) {
  const parsed = Buffer.isBuffer(frame) ? parseFrame(frame) : frame;

  if (parsed.type !== FrameType.NOTIFICATION) {
    return null;
  }

  if (parsed.command !== Command.SINGLE_POLL && parsed.command !== Command.MULTIPLE_POLL) {
    return null;
  }

  if (parsed.params.length < 5) {
    throw new Error('Inventory frame does not include RSSI, PC, EPC, and CRC fields');
  }

  const epcBytes = parsed.params.subarray(3, parsed.params.length - 2);
  const rssiRaw = parsed.params[0];
  const rssiDbm = rssiRaw > 127 ? rssiRaw - 256 : rssiRaw;

  return {
    command: parsed.command,
    rssiRaw,
    rssiDbm,
    pc: bufferToHex(parsed.params.subarray(1, 3)),
    epc: bufferToHex(epcBytes),
    crc: bufferToHex(parsed.params.subarray(parsed.params.length - 2)),
    rawFrame: bufferToHex(parsed.raw),
    checksumValid: parsed.checksumValid,
  };
}

function parseTagOperationParams(params, { statusByte = false } = {}) {
  const payload = toBuffer(params);

  if (payload.length < 3) {
    throw new Error('Tag operation response is too short');
  }

  const pcEpcLength = payload[0];
  const dataStart = 1 + pcEpcLength;

  if (pcEpcLength < 2 || payload.length < dataStart) {
    throw new Error('Invalid PC+EPC length in tag operation response');
  }

  const rest = payload.subarray(dataStart);

  return {
    pcEpcLength,
    pc: bufferToHex(payload.subarray(1, 3)),
    epc: bufferToHex(payload.subarray(3, dataStart)),
    data: bufferToHex(statusByte && rest.length > 0 ? rest.subarray(0, -1) : rest),
    status: statusByte && rest.length > 0 ? rest[rest.length - 1] : undefined,
  };
}

function parseReadMemoryFrame(frame) {
  const parsed = Buffer.isBuffer(frame) ? parseFrame(frame) : frame;

  if (parsed.type !== FrameType.RESPONSE || parsed.command !== Command.READ_LABEL) {
    return null;
  }

  return parseTagOperationParams(parsed.params);
}

function parseWriteMemoryFrame(frame) {
  const parsed = Buffer.isBuffer(frame) ? parseFrame(frame) : frame;

  if (parsed.type !== FrameType.RESPONSE || parsed.command !== Command.WRITE_LABEL) {
    return null;
  }

  return parseTagOperationParams(parsed.params, { statusByte: true });
}

function describeErrorCode(code) {
  if (ErrorCode[code]) {
    return ErrorCode[code];
  }

  const operationPrefix = code & 0xf0;
  const tagCode = code & 0x0f;

  if (OperationErrorPrefix[operationPrefix]) {
    const tagMessage = TagErrorCode[tagCode] || `tag error 0x${byteToHex(tagCode)}`;
    return `${OperationErrorPrefix[operationPrefix]}: ${tagMessage}`;
  }

  return `Unknown error 0x${byteToHex(code)}`;
}

class R200FrameAccumulator {
  constructor({ maxFrameLength = 4096 } = {}) {
    this.maxFrameLength = maxFrameLength;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, toBuffer(chunk)]);
    const frames = [];

    while (this.buffer.length > 0) {
      const start = this.buffer.indexOf(FRAME_HEADER);

      if (start === -1) {
        this.buffer = Buffer.alloc(0);
        break;
      }

      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }

      if (this.buffer.length < 5) {
        break;
      }

      const paramLength = (this.buffer[3] << 8) | this.buffer[4];
      const frameLength = paramLength + 7;

      if (frameLength > this.maxFrameLength) {
        this.buffer = this.buffer.subarray(1);
        continue;
      }

      if (this.buffer.length < frameLength) {
        break;
      }

      const frame = this.buffer.subarray(0, frameLength);

      if (frame[frameLength - 1] !== FRAME_END) {
        this.buffer = this.buffer.subarray(1);
        continue;
      }

      frames.push(Buffer.from(frame));
      this.buffer = this.buffer.subarray(frameLength);
    }

    return frames;
  }
}

module.exports = {
  FRAME_HEADER,
  FRAME_END,
  FrameType,
  Command,
  MemoryBank,
  R200FrameAccumulator,
  bufferToHex,
  buildFrame,
  buildMultiplePollCommand,
  buildReadMemoryCommand,
  buildSetSelectByEpcCommand,
  buildSetSelectModeCommand,
  buildSinglePollCommand,
  buildStopMultiplePollCommand,
  buildWriteMemoryCommand,
  checksumFor,
  describeErrorCode,
  hexToBuffer,
  normalizeMemoryBank,
  parseFrame,
  parseInventoryFrame,
  parseReadMemoryFrame,
  parseTagOperationParams,
  parseWriteMemoryFrame,
};
