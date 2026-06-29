#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  Command,
  FrameType,
  R200FrameAccumulator,
  buildMultiplePollCommand,
  buildSinglePollCommand,
  buildStopMultiplePollCommand,
  describeErrorCode,
  parseFrame,
  parseInventoryFrame,
} = require('./r200-protocol');

let SerialPort;

try {
  ({ SerialPort } = require('serialport'));
} catch (error) {
  console.error('O pacote "serialport" nao esta instalado. Rode "npm install" antes de iniciar a leitura.');
  process.exit(1);
}

const DEFAULT_OPTIONS = Object.freeze({
  port: 'usbserial-20320',
  baudRate: 115200,
  csv: 'data/uhf-readings.csv',
  mode: 'multi',
  pollIntervalMs: 250,
  restartMs: 60_000,
  multiCount: 0xffff,
  dedupeMs: 0,
  lock: false,
  listPorts: false,
  raw: false,
  verbose: false,
});

function usage() {
  return `
Uso:
  npm run read
  node src/read-tags.js --port usbserial-20320 --csv data/uhf-readings.csv

Opcoes:
  -p, --port <porta>          Porta serial. Aceita "usbserial-20320" ou caminho completo.
                              Padrao: ${DEFAULT_OPTIONS.port}
  -b, --baud <baud>           Baud rate. Padrao: ${DEFAULT_OPTIONS.baudRate}
  -c, --csv <arquivo>         Arquivo CSV de saida. Padrao: ${DEFAULT_OPTIONS.csv}
  --mode <multi|single>       Inventario continuo por polling multiplo ou single poll em loop.
                              Padrao: ${DEFAULT_OPTIONS.mode}
  --poll-interval-ms <ms>     Intervalo do single poll. Padrao: ${DEFAULT_OPTIONS.pollIntervalMs}
  --restart-ms <ms>           Reinicia o polling multiplo periodicamente. 0 desativa.
                              Padrao: ${DEFAULT_OPTIONS.restartMs}
  --multi-count <n>           Quantidade enviada ao comando 0x27. Padrao: ${DEFAULT_OPTIONS.multiCount}
  --dedupe-ms <ms>            Ignora leituras repetidas do mesmo EPC dentro da janela. Padrao: 0
  --lock                      Usa lock exclusivo da porta serial.
  --raw                       Inclui o frame hexadecimal cru no log do console.
  --verbose                   Exibe respostas que nao sao leitura de tag.
  --list-ports                Lista portas seriais detectadas e sai.
  -h, --help                  Mostra esta ajuda.
`.trim();
}

function readValue(argv, index, optionName) {
  const value = argv[index + 1];

  if (!value || value.startsWith('-')) {
    throw new Error(`Opcao ${optionName} precisa de um valor`);
  }

  return value;
}

function parseInteger(value, optionName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Opcao ${optionName} deve ser um inteiro entre ${min} e ${max}`);
  }

  return parsed;
}

function parseArgs(argv) {
  const options = { ...DEFAULT_OPTIONS };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-p':
      case '--port':
        options.port = readValue(argv, i, arg);
        i += 1;
        break;
      case '-b':
      case '--baud':
        options.baudRate = parseInteger(readValue(argv, i, arg), arg, { min: 1 });
        i += 1;
        break;
      case '-c':
      case '--csv':
        options.csv = readValue(argv, i, arg);
        i += 1;
        break;
      case '--mode':
        options.mode = readValue(argv, i, arg);
        if (!['multi', 'single'].includes(options.mode)) {
          throw new Error('Opcao --mode deve ser "multi" ou "single"');
        }
        i += 1;
        break;
      case '--poll-interval-ms':
        options.pollIntervalMs = parseInteger(readValue(argv, i, arg), arg, { min: 10 });
        i += 1;
        break;
      case '--restart-ms':
        options.restartMs = parseInteger(readValue(argv, i, arg), arg);
        i += 1;
        break;
      case '--multi-count':
        options.multiCount = parseInteger(readValue(argv, i, arg), arg, { min: 0, max: 0xffff });
        i += 1;
        break;
      case '--dedupe-ms':
        options.dedupeMs = parseInteger(readValue(argv, i, arg), arg);
        i += 1;
        break;
      case '--lock':
        options.lock = true;
        break;
      case '--list-ports':
        options.listPorts = true;
        break;
      case '--raw':
        options.raw = true;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      default:
        throw new Error(`Opcao desconhecida: ${arg}`);
    }
  }

  return options;
}

async function resolvePortPath(portName) {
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

function preferOutgoingMacDevice(serialPath) {
  const ttyPrefix = '/dev/tty.';

  if (!serialPath.startsWith(ttyPrefix)) {
    return serialPath;
  }

  const outgoingPath = `/dev/cu.${serialPath.slice(ttyPrefix.length)}`;
  return fs.existsSync(outgoingPath) ? outgoingPath : serialPath;
}

function csvEscape(value) {
  const text = String(value ?? '');

  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }

  return text;
}

function csvLine(values) {
  return `${values.map(csvEscape).join(',')}\n`;
}

function createCsvWriter(csvPath) {
  const outputPath = path.resolve(csvPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const shouldWriteHeader = !fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0;
  const stream = fs.createWriteStream(outputPath, { flags: 'a' });

  if (shouldWriteHeader) {
    stream.write(csvLine([
      'timestamp',
      'epc',
      'pc',
      'rssi_raw',
      'rssi_dbm',
      'crc',
      'command',
      'frame_type',
      'read_count',
      'raw_frame',
    ]));
  }

  return { outputPath, stream };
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
    if (!serialPort.isOpen) {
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

function endStream(stream) {
  return new Promise((resolve) => {
    stream.end(resolve);
  });
}

function commandName(command) {
  switch (command) {
    case Command.SINGLE_POLL:
      return '0x22';
    case Command.MULTIPLE_POLL:
      return '0x27';
    default:
      return `0x${command.toString(16).padStart(2, '0').toUpperCase()}`;
  }
}

async function listPorts() {
  const ports = await SerialPort.list();

  if (ports.length === 0) {
    console.log('Nenhuma porta serial detectada.');
    return;
  }

  for (const port of ports) {
    const details = [
      port.path,
      port.manufacturer,
      port.serialNumber ? `serial=${port.serialNumber}` : null,
      port.vendorId ? `vendor=${port.vendorId}` : null,
      port.productId ? `product=${port.productId}` : null,
    ].filter(Boolean);
    console.log(details.join('  '));
  }
}

async function main() {
  let options;

  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error('');
    console.error(usage());
    process.exit(2);
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  if (options.listPorts) {
    await listPorts();
    return;
  }

  const serialPath = await resolvePortPath(options.port);
  const { outputPath, stream: csvStream } = createCsvWriter(options.csv);
  const serialPort = new SerialPort({
    path: serialPath,
    baudRate: options.baudRate,
    lock: options.lock,
    autoOpen: false,
  });
  const accumulator = new R200FrameAccumulator();
  const readCounts = new Map();
  const lastSeenAt = new Map();
  const intervals = new Set();

  let stopping = false;

  async function sendStopCommand() {
    try {
      await writeFrame(serialPort, buildStopMultiplePollCommand());
    } catch (error) {
      if (options.verbose) {
        console.error(`Falha ao enviar stop polling: ${error.message}`);
      }
    }
  }

  async function startMultiplePolling() {
    await writeFrame(serialPort, buildMultiplePollCommand(options.multiCount));
    console.log(`Polling multiplo iniciado: count=${options.multiCount}`);
  }

  function logInventory(reading) {
    const timestamp = new Date().toISOString();
    const previousTimestamp = lastSeenAt.get(reading.epc) || 0;
    const now = Date.now();

    if (options.dedupeMs > 0 && now - previousTimestamp < options.dedupeMs) {
      return;
    }

    lastSeenAt.set(reading.epc, now);

    const readCount = (readCounts.get(reading.epc) || 0) + 1;
    readCounts.set(reading.epc, readCount);

    const values = [
      timestamp,
      reading.epc,
      reading.pc,
      reading.rssiRaw,
      reading.rssiDbm,
      reading.crc,
      commandName(reading.command),
      `0x${FrameType.NOTIFICATION.toString(16).padStart(2, '0').toUpperCase()}`,
      readCount,
      reading.rawFrame,
    ];

    csvStream.write(csvLine(values));

    const rawSuffix = options.raw ? ` raw=${reading.rawFrame}` : '';
    const checksumSuffix = reading.checksumValid ? '' : ' checksum=INVALIDO';
    console.log(
      `[${timestamp}] EPC=${reading.epc} RSSI=${reading.rssiDbm}dBm ` +
      `PC=${reading.pc} CRC=${reading.crc} count=${readCount}${checksumSuffix}${rawSuffix}`,
    );
  }

  function handleParsedFrame(parsed) {
    if (!parsed.checksumValid) {
      console.error(`Frame com checksum invalido: esperado 0x${parsed.expectedChecksum.toString(16).padStart(2, '0').toUpperCase()}, recebido 0x${parsed.checksum.toString(16).padStart(2, '0').toUpperCase()}`);
      return;
    }

    const inventory = parseInventoryFrame(parsed);

    if (inventory) {
      logInventory(inventory);
      return;
    }

    if (parsed.type === FrameType.RESPONSE && parsed.command === Command.EXECUTION_FAILURE) {
      const errorCode = parsed.params[0];

      if (options.verbose || errorCode !== 0x15) {
        console.log(`Resposta de erro do leitor: 0x${errorCode.toString(16).padStart(2, '0').toUpperCase()} ${describeErrorCode(errorCode)}`);
      }
      return;
    }

    if (options.verbose) {
      console.log(
        `Frame recebido: type=0x${parsed.type.toString(16).padStart(2, '0').toUpperCase()} ` +
        `command=0x${parsed.command.toString(16).padStart(2, '0').toUpperCase()} bytes=${parsed.raw.length}`,
      );
    }
  }

  serialPort.on('data', (chunk) => {
    const frames = accumulator.push(chunk);

    for (const frame of frames) {
      try {
        handleParsedFrame(parseFrame(frame));
      } catch (error) {
        console.error(`Nao foi possivel parsear frame R200: ${error.message}`);
      }
    }
  });

  serialPort.on('error', (error) => {
    console.error(`Erro na porta serial: ${error.message}`);
  });

  async function shutdown(signal) {
    if (stopping) {
      return;
    }

    stopping = true;

    for (const interval of intervals) {
      clearInterval(interval);
    }

    console.log(`\nEncerrando (${signal})...`);

    if (serialPort.isOpen) {
      await sendStopCommand();
      await closeSerialPort(serialPort);
    }

    await endStream(csvStream);
    console.log(`CSV salvo em ${outputPath}`);
  }

  process.once('SIGINT', () => {
    shutdown('SIGINT').then(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM').then(() => process.exit(0));
  });

  await openSerialPort(serialPort);
  console.log(`Lendo R200 em ${serialPath} @ ${options.baudRate} baud`);
  console.log(`CSV: ${outputPath}`);

  await sendStopCommand();

  if (options.mode === 'multi') {
    await startMultiplePolling();

    if (options.restartMs > 0) {
      const interval = setInterval(async () => {
        if (stopping || !serialPort.isOpen) {
          return;
        }

        try {
          await sendStopCommand();
          await startMultiplePolling();
        } catch (error) {
          console.error(`Falha ao reiniciar polling multiplo: ${error.message}`);
        }
      }, options.restartMs);
      intervals.add(interval);
    }
  } else {
    const interval = setInterval(async () => {
      if (stopping || !serialPort.isOpen) {
        return;
      }

      try {
        await writeFrame(serialPort, buildSinglePollCommand());
      } catch (error) {
        console.error(`Falha ao enviar single poll: ${error.message}`);
      }
    }, options.pollIntervalMs);
    intervals.add(interval);
    await writeFrame(serialPort, buildSinglePollCommand());
    console.log(`Single poll em loop a cada ${options.pollIntervalMs}ms`);
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
