'use strict';

const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {
  Command,
  FrameType,
  MemoryBank,
  R200FrameAccumulator,
  buildMultiplePollCommand,
  buildReadMemoryCommand,
  buildSetSelectByEpcCommand,
  buildSetSelectModeCommand,
  buildSinglePollCommand,
  buildStopMultiplePollCommand,
  buildWriteMemoryCommand,
  bufferToHex,
  describeErrorCode,
  hexToBuffer,
  parseFrame,
  parseInventoryFrame,
  parseReadMemoryFrame,
  parseTagOperationParams,
  parseWriteMemoryFrame,
} = require('./r200-protocol');

let SerialPort;

try {
  ({ SerialPort } = require('serialport'));
} catch (error) {
  SerialPort = null;
}

const DEFAULT_PORT = 'usbserial-20320';
const DEFAULT_BAUD_RATE = 115200;

function ensureSerialPortPackage() {
  if (!SerialPort) {
    throw new Error('O pacote "serialport" nao esta instalado. Rode "npm install" antes de usar R200Reader.');
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function preferOutgoingMacDevice(serialPath) {
  const ttyPrefix = '/dev/tty.';

  if (!serialPath.startsWith(ttyPrefix)) {
    return serialPath;
  }

  const outgoingPath = `/dev/cu.${serialPath.slice(ttyPrefix.length)}`;
  return fs.existsSync(outgoingPath) ? outgoingPath : serialPath;
}

async function resolvePortPath(portName = DEFAULT_PORT) {
  ensureSerialPortPackage();

  if (portName.includes('/')) {
    return portName;
  }

  const ports = await SerialPort.list().catch(() => []);
  const detected = ports.find((port) => {
    const basename = path.basename(port.path);
    return basename === portName || basename.endsWith(`.${portName}`) || port.path.endsWith(portName);
  });

  if (detected) {
    return preferOutgoingMacDevice(detected.path);
  }

  const candidates = [
    `/dev/cu.${portName}`,
    `/dev/tty.${portName}`,
    `/dev/${portName}`,
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function openSerialPort(serialPort) {
  return new Promise((resolve, reject) => {
    serialPort.open((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function closeSerialPort(serialPort) {
  return new Promise((resolve) => {
    if (!serialPort || !serialPort.isOpen) {
      resolve();
      return;
    }

    serialPort.close(() => resolve());
  });
}

function writeFrame(serialPort, frame) {
  return new Promise((resolve, reject) => {
    serialPort.write(frame, (writeError) => {
      if (writeError) {
        reject(writeError);
        return;
      }

      serialPort.drain((drainError) => {
        if (drainError) {
          reject(drainError);
          return;
        }

        resolve();
      });
    });
  });
}

function parseExecutionFailure(frame) {
  const errorCode = frame.params[0];
  let tag = null;

  if (frame.params.length > 1) {
    try {
      tag = parseTagOperationParams(frame.params.subarray(1));
    } catch (error) {
      tag = null;
    }
  }

  return {
    errorCode,
    message: describeErrorCode(errorCode),
    tag,
    rawFrame: bufferToHex(frame.raw),
  };
}

function defaultErrorMatcher(errorCode) {
  return errorCode === 0x17;
}

class R200CommandError extends Error {
  constructor(response) {
    const failure = parseExecutionFailure(response);
    super(`R200 command failed: 0x${failure.errorCode.toString(16).padStart(2, '0').toUpperCase()} ${failure.message}`);
    this.name = 'R200CommandError';
    this.errorCode = failure.errorCode;
    this.response = response;
    this.tag = failure.tag;
    this.rawFrame = failure.rawFrame;
  }
}

class R200Reader extends EventEmitter {
  constructor({
    port = DEFAULT_PORT,
    baudRate = DEFAULT_BAUD_RATE,
    lock = false,
    responseTimeoutMs = 1500,
  } = {}) {
    super();
    this.port = port;
    this.baudRate = baudRate;
    this.lock = lock;
    this.responseTimeoutMs = responseTimeoutMs;
    this.serialPath = null;
    this.serialPort = null;
    this.accumulator = new R200FrameAccumulator();
    this.pendingResponses = [];
    this.intervals = new Set();
    this.inventoryActive = false;
    this.inventoryOptions = null;
  }

  static async listPorts() {
    ensureSerialPortPackage();
    return SerialPort.list();
  }

  static resolvePortPath(portName) {
    return resolvePortPath(portName);
  }

  async open() {
    ensureSerialPortPackage();

    if (this.serialPort?.isOpen) {
      return this.serialPath;
    }

    this.serialPath = await resolvePortPath(this.port);
    this.serialPort = new SerialPort({
      path: this.serialPath,
      baudRate: this.baudRate,
      lock: this.lock,
      autoOpen: false,
    });

    this.serialPort.on('data', (chunk) => this._handleData(chunk));
    this.serialPort.on('error', (error) => this.emit('serialError', error));

    await openSerialPort(this.serialPort);
    return this.serialPath;
  }

  async close({ stopInventory = true } = {}) {
    if (stopInventory) {
      await this.stopInventory({ ignoreTimeout: true });
    }

    this._clearIntervals();
    this._rejectPending(new Error('R200 serial port closed'));
    await closeSerialPort(this.serialPort);
    this.serialPort = null;
  }

  async startInventory({
    mode = 'multi',
    multiCount = 0xffff,
    pollIntervalMs = 250,
    restartMs = 60_000,
  } = {}) {
    if (mode !== 'multi' && mode !== 'single') {
      throw new Error('Inventory mode must be "multi" or "single"');
    }

    await this.open();
    await this.stopInventory({ ignoreTimeout: true });

    this.inventoryOptions = { mode, multiCount, pollIntervalMs, restartMs };
    this.inventoryActive = true;

    if (mode === 'multi') {
      await this._writeFrame(buildMultiplePollCommand(multiCount));

      if (restartMs > 0) {
        const interval = setInterval(() => {
          this._restartMultiplePolling().catch((error) => this.emit('commandError', error));
        }, restartMs);
        this.intervals.add(interval);
      }

      return;
    }

    const interval = setInterval(() => {
      this._writeFrame(buildSinglePollCommand()).catch((error) => this.emit('commandError', error));
    }, pollIntervalMs);
    this.intervals.add(interval);
    await this._writeFrame(buildSinglePollCommand());
  }

  async stopInventory({ ignoreTimeout = false } = {}) {
    this._clearIntervals();
    this.inventoryActive = false;

    if (!this.serialPort?.isOpen) {
      return null;
    }

    try {
      const response = await this._sendCommand(buildStopMultiplePollCommand(), {
        expectedCommands: [Command.STOP_MULTIPLE_POLL],
        timeoutMs: 500,
      });
      await delay(50);
      return response;
    } catch (error) {
      if (!ignoreTimeout) {
        throw error;
      }

      await delay(50);
      return null;
    }
  }

  async selectTagByEpc(epc, { selectMode } = {}) {
    await this.open();
    const response = await this._sendCommand(buildSetSelectByEpcCommand(epc), {
      expectedCommands: [Command.SET_SELECT_PARAMETER],
      errorMatcher: defaultErrorMatcher,
    });

    if (response.params[0] !== 0x00) {
      throw new Error(`R200 returned non-zero Select status 0x${response.params[0].toString(16).padStart(2, '0').toUpperCase()}`);
    }

    if (selectMode !== undefined) {
      await this.setSelectMode(selectMode);
    }

    return response;
  }

  async setSelectMode(mode = 0x02) {
    await this.open();
    return this._sendCommand(buildSetSelectModeCommand(mode), {
      expectedCommands: [Command.SET_SEND_SELECT, Command.SET_SELECT_PARAMETER],
      errorMatcher: defaultErrorMatcher,
    });
  }

  async clearSelect() {
    return this.setSelectMode(0x01);
  }

  async readMemory({
    epc,
    accessPassword = 0x00000000,
    memoryBank = MemoryBank.USER,
    startAddress = 0,
    wordCount = 1,
    timeoutMs = 3000,
    resumeInventory = true,
  } = {}) {
    if (!epc) {
      throw new Error('readMemory requires an EPC to select exactly one tag');
    }

    return this._withPausedInventory(async () => {
      await this.selectTagByEpc(epc);
      return this._readSelectedMemory({ accessPassword, memoryBank, startAddress, wordCount, timeoutMs });
    }, { resumeInventory });
  }

  async writeMemory({
    epc,
    accessPassword = 0x00000000,
    memoryBank = MemoryBank.USER,
    startAddress = 0,
    data,
    verify = false,
    timeoutMs = 5000,
    resumeInventory = true,
  } = {}) {
    if (!epc) {
      throw new Error('writeMemory requires an EPC to select exactly one tag');
    }

    const writeBytes = hexToBuffer(data, 'write data');

    if (writeBytes.length === 0 || writeBytes.length % 2 !== 0 || writeBytes.length > 64) {
      throw new RangeError('writeMemory data must contain 1 to 64 bytes and an even number of bytes');
    }

    return this._withPausedInventory(async () => {
      await this.selectTagByEpc(epc);
      const writeResult = await this._writeSelectedMemory({
        accessPassword,
        memoryBank,
        startAddress,
        data: writeBytes,
        timeoutMs,
      });

      if (!verify) {
        return writeResult;
      }

      const verifyResult = await this._readSelectedMemory({
        accessPassword,
        memoryBank,
        startAddress,
        wordCount: writeBytes.length / 2,
        timeoutMs,
      });
      const expected = bufferToHex(writeBytes);

      return {
        ...writeResult,
        verified: verifyResult.data === expected,
        expectedData: expected,
        verifyData: verifyResult.data,
        verifyResult,
      };
    }, { resumeInventory });
  }

  async _readSelectedMemory({ accessPassword, memoryBank, startAddress, wordCount, timeoutMs }) {
    const response = await this._sendCommand(buildReadMemoryCommand({
      accessPassword,
      memoryBank,
      startAddress,
      wordCount,
    }), {
      expectedCommands: [Command.READ_LABEL],
      timeoutMs,
      errorMatcher: (code) => code === 0x09 || code === 0x16 || code === 0x17 || (code >= 0xa0 && code <= 0xaf),
    });

    return parseReadMemoryFrame(response);
  }

  async _writeSelectedMemory({ accessPassword, memoryBank, startAddress, data, timeoutMs }) {
    const response = await this._sendCommand(buildWriteMemoryCommand({
      accessPassword,
      memoryBank,
      startAddress,
      data,
    }), {
      expectedCommands: [Command.WRITE_LABEL],
      timeoutMs,
      errorMatcher: (code) => code === 0x10 || code === 0x16 || code === 0x17 || (code >= 0xb0 && code <= 0xbf),
    });

    return parseWriteMemoryFrame(response);
  }

  async _withPausedInventory(operation, { resumeInventory = true } = {}) {
    const inventoryOptions = this.inventoryActive ? { ...this.inventoryOptions } : null;

    if (inventoryOptions) {
      await this.stopInventory({ ignoreTimeout: true });
    }

    try {
      return await operation();
    } finally {
      if (inventoryOptions && resumeInventory) {
        await this.startInventory(inventoryOptions);
      }
    }
  }

  async _restartMultiplePolling() {
    if (!this.inventoryActive || this.inventoryOptions?.mode !== 'multi' || !this.serialPort?.isOpen) {
      return;
    }

    await this._writeFrame(buildStopMultiplePollCommand());
    await delay(50);
    await this._writeFrame(buildMultiplePollCommand(this.inventoryOptions.multiCount));
  }

  async _sendCommand(frame, {
    expectedCommands = [],
    errorMatcher = null,
    timeoutMs = this.responseTimeoutMs,
  } = {}) {
    await this.open();

    const pending = this._createPending({ expectedCommands, errorMatcher, timeoutMs });

    try {
      await this._writeFrame(frame);
      return await pending.promise;
    } catch (error) {
      this._removePending(pending);
      throw error;
    }
  }

  _createPending({ expectedCommands, errorMatcher, timeoutMs }) {
    let timeout = null;
    const pending = {
      expectedCommands: new Set(expectedCommands),
      errorMatcher,
      resolve: null,
      reject: null,
      promise: null,
    };

    pending.promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
      timeout = setTimeout(() => {
        this._removePending(pending);
        reject(new Error(`Timed out waiting ${timeoutMs}ms for R200 response`));
      }, timeoutMs);
    }).finally(() => {
      clearTimeout(timeout);
    });

    this.pendingResponses.push(pending);
    return pending;
  }

  _handleData(chunk) {
    const frames = this.accumulator.push(chunk);

    for (const frame of frames) {
      try {
        const parsed = parseFrame(frame);
        this._handleParsedFrame(parsed);
      } catch (error) {
        this.emit('frameError', error);
      }
    }
  }

  _handleParsedFrame(parsed) {
    if (!parsed.checksumValid) {
      this.emit('frameError', new Error(`Invalid R200 checksum for frame ${bufferToHex(parsed.raw)}`));
      return;
    }

    const inventory = parseInventoryFrame(parsed);

    if (inventory) {
      this.emit('tag', inventory);
      return;
    }

    if (parsed.type === FrameType.RESPONSE && this._settlePending(parsed)) {
      return;
    }

    if (
      parsed.type === FrameType.RESPONSE &&
      parsed.command === Command.EXECUTION_FAILURE &&
      parsed.params[0] !== 0x15
    ) {
      this.emit('commandError', new R200CommandError(parsed));
      return;
    }

    this.emit('frame', parsed);
  }

  _settlePending(parsed) {
    const index = this.pendingResponses.findIndex((pending) => this._matchesPending(pending, parsed));

    if (index === -1) {
      return false;
    }

    const [pending] = this.pendingResponses.splice(index, 1);

    if (parsed.command === Command.EXECUTION_FAILURE) {
      pending.reject(new R200CommandError(parsed));
      return true;
    }

    pending.resolve(parsed);
    return true;
  }

  _matchesPending(pending, parsed) {
    if (parsed.type !== FrameType.RESPONSE) {
      return false;
    }

    if (parsed.command === Command.EXECUTION_FAILURE) {
      const errorCode = parsed.params[0];
      return typeof pending.errorMatcher === 'function' && pending.errorMatcher(errorCode);
    }

    return pending.expectedCommands.size === 0 || pending.expectedCommands.has(parsed.command);
  }

  _removePending(pending) {
    const index = this.pendingResponses.indexOf(pending);

    if (index !== -1) {
      this.pendingResponses.splice(index, 1);
    }
  }

  _rejectPending(error) {
    const pending = this.pendingResponses.splice(0);

    for (const item of pending) {
      item.reject(error);
    }
  }

  _clearIntervals() {
    for (const interval of this.intervals) {
      clearInterval(interval);
    }

    this.intervals.clear();
  }

  async _writeFrame(frame) {
    if (!this.serialPort?.isOpen) {
      throw new Error('R200 serial port is not open');
    }

    await writeFrame(this.serialPort, frame);
  }
}

module.exports = {
  DEFAULT_BAUD_RATE,
  DEFAULT_PORT,
  MemoryBank,
  R200CommandError,
  R200Reader,
  resolvePortPath,
};
