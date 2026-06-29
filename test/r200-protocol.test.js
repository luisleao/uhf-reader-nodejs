'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  R200FrameAccumulator,
  buildReadMemoryCommand,
  buildMultiplePollCommand,
  buildSetSelectByEpcCommand,
  buildSetSelectModeCommand,
  buildSinglePollCommand,
  buildStopMultiplePollCommand,
  buildWriteMemoryCommand,
  describeErrorCode,
  parseFrame,
  parseInventoryFrame,
  parseReadMemoryFrame,
  parseWriteMemoryFrame,
} = require('../src/r200-protocol');

test('builds command frames from the R200 protocol examples', () => {
  assert.equal(buildSinglePollCommand().toString('hex').toUpperCase(), 'AA0022000022DD');
  assert.equal(buildMultiplePollCommand(10000).toString('hex').toUpperCase(), 'AA0027000322271083DD');
  assert.equal(buildMultiplePollCommand(0xffff).toString('hex').toUpperCase(), 'AA0027000322FFFF4ADD');
  assert.equal(buildStopMultiplePollCommand().toString('hex').toUpperCase(), 'AA0028000028DD');
});

test('parses an inventory notification frame', () => {
  const frame = Buffer.from('AA02220011C9340030751FEB705C5904E3D50D703A76EFDD', 'hex');
  const parsed = parseFrame(frame);
  const inventory = parseInventoryFrame(parsed);

  assert.equal(parsed.checksumValid, true);
  assert.equal(inventory.rssiRaw, 0xC9);
  assert.equal(inventory.rssiDbm, -55);
  assert.equal(inventory.pc, '3400');
  assert.equal(inventory.epc, '30751FEB705C5904E3D50D70');
  assert.equal(inventory.crc, '3A76');
});

test('builds Select, read, and write frames from the R200 protocol examples', () => {
  assert.equal(
    buildSetSelectByEpcCommand('30751FEB705C5904E3D50D70').toString('hex').toUpperCase(),
    'AA000C00130100000020600030751FEB705C5904E3D50D70ADDD',
  );
  assert.equal(buildSetSelectModeCommand(0x01).toString('hex').toUpperCase(), 'AA001200010114DD');
  assert.equal(
    buildReadMemoryCommand({
      accessPassword: '0000FFFF',
      memoryBank: 'user',
      startAddress: 0,
      wordCount: 2,
    }).toString('hex').toUpperCase(),
    'AA003900090000FFFF030000000245DD',
  );
  assert.equal(
    buildWriteMemoryCommand({
      accessPassword: '0000FFFF',
      memoryBank: 'user',
      startAddress: 0,
      data: '12345678',
    }).toString('hex').toUpperCase(),
    'AA0049000D0000FFFF0300000002123456786DDD',
  );
});

test('parses read and write tag operation responses', () => {
  const readFrame = parseFrame(Buffer.from('AA013900130E340030751FEB705C5904E3D50D7012345678B0DD', 'hex'));
  const writeFrame = parseFrame(Buffer.from('AA014900100E340030751FEB705C5904E3D50D7000A9DD', 'hex'));

  assert.equal(readFrame.checksumValid, true);
  assert.equal(writeFrame.checksumValid, true);
  assert.deepEqual(parseReadMemoryFrame(readFrame), {
    pcEpcLength: 0x0E,
    pc: '3400',
    epc: '30751FEB705C5904E3D50D70',
    data: '12345678',
    status: undefined,
  });
  assert.deepEqual(parseWriteMemoryFrame(writeFrame), {
    pcEpcLength: 0x0E,
    pc: '3400',
    epc: '30751FEB705C5904E3D50D70',
    data: '',
    status: 0,
  });
});

test('accumulates frames across chunks and discards noise', () => {
  const accumulator = new R200FrameAccumulator();

  assert.deepEqual(accumulator.push(Buffer.from('0001AA0022', 'hex')), []);

  const frames = accumulator.push(Buffer.from('000022DDAA0028000028DD', 'hex'));

  assert.equal(frames.length, 2);
  assert.equal(frames[0].toString('hex').toUpperCase(), 'AA0022000022DD');
  assert.equal(frames[1].toString('hex').toUpperCase(), 'AA0028000028DD');
});

test('describes Gen2 operation error codes', () => {
  assert.equal(
    describeErrorCode(0xA3),
    'Read error: Memory overrun: bank/address/length is not supported by this tag',
  );
  assert.equal(
    describeErrorCode(0xB3),
    'Write error: Memory overrun: bank/address/length is not supported by this tag',
  );
});
