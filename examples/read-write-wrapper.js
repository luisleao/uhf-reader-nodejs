#!/usr/bin/env node
'use strict';

const { R200Reader, normalizeMemoryBank } = require('../src');

const targetEpc = process.env.TARGET_EPC; // || 'E28069150000401B966290BC';
const writeHex = normalizeWriteHex(process.env.WRITE_HEX); // || '43414958412D30303100';
const memoryBank = parseMemoryBankEnv(process.env.MEMORY_BANK || 'USER');
const startAddress = parseWordEnv(process.env.START_WORD, 'START_WORD', 0);
const readWords = parseWordEnv(process.env.READ_WORDS, 'READ_WORDS', 2);

if (!targetEpc) {
  console.error('Defina TARGET_EPC para habilitar leitura/gravação programática.');
  console.error('Exemplo: TARGET_EPC=E28069150000401B966290BC WRITE_HEX=43414958412D30303100 node examples/read-write-wrapper.js');
  process.exit(2);
}

function normalizeWriteHex(value) {
  if (!value) {
    return null;
  }

  const normalized = value.replace(/^0x/i, '').replace(/\s+/g, '').toUpperCase();

  if (normalized.length === 0 || normalized.length % 2 !== 0 || /[^0-9A-F]/.test(normalized)) {
    console.error('WRITE_HEX deve conter hexadecimal valido com quantidade par de caracteres.');
    process.exit(2);
  }

  const byteLength = normalized.length / 2;

  if (byteLength % 2 !== 0) {
    console.error(`WRITE_HEX tem ${byteLength} bytes. O R200 grava words de 16 bits, entao use quantidade par de bytes.`);
    console.error(`Sugestao com padding zero: WRITE_HEX=${normalized}00`);
    process.exit(2);
  }

  if (byteLength > 64) {
    console.error('WRITE_HEX nao pode passar de 64 bytes por comando R200.');
    process.exit(2);
  }

  return normalized;
}

function parseWordEnv(value, name, defaultValue) {
  if (value === undefined || value === '') {
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) {
    console.error(`${name} deve ser um inteiro entre 0 e 65535.`);
    process.exit(2);
  }

  return parsed;
}

function parseMemoryBankEnv(value) {
  try {
    return normalizeMemoryBank(value);
  } catch (error) {
    console.error(error.message);
    console.error('Use MEMORY_BANK=USER, EPC, TID ou RESERVED.');
    process.exit(2);
  }
}

const reader = new R200Reader({
  port: process.env.R200_PORT || 'usbserial-20320',
  baudRate: Number.parseInt(process.env.R200_BAUD || '115200', 10),
});

let busy = false;
let done = false;

reader.on('tag', async (tag) => {
  console.log(`tag EPC=${tag.epc} RSSI=${tag.rssiDbm}dBm`);

  if (busy || done || tag.epc !== targetEpc) {
    return;
  }

  busy = true;

  try {
    if (writeHex) {
      const result = await reader.writeMemory({
        epc: tag.epc,
        memoryBank,
        startAddress,
        data: writeHex,
        verify: true,
      });
      console.log(`write status=0x${(result.status ?? 0).toString(16).padStart(2, '0').toUpperCase()} verified=${result.verified}`);

      if (!result.verified) {
        throw new Error(`WRITE_FAIL expected=${result.expectedData} read=${result.verifyData}`);
      }

      console.log(`WRITE_OK epc=${tag.epc} data=${result.verifyData}`);
    } else {
      const current = await reader.readMemory({
        epc: tag.epc,
        memoryBank,
        startAddress,
        wordCount: readWords,
      });
      console.log(`READ_OK epc=${tag.epc} data=${current.data}`);
    }

    done = true;
    await reader.close();
    process.exit(0);
  } catch (error) {
    console.error(error.message);
    done = true;
    await reader.close();
    process.exit(1);
  } finally {
    busy = false;
  }
});

reader.on('serialError', (error) => console.error(`serial: ${error.message}`));
reader.on('commandError', (error) => console.error(error.message));

async function main() {
  const serialPath = await reader.open();
  console.log(`Lendo em ${serialPath}`);
  await reader.startInventory({ mode: 'multi' });
}

process.once('SIGINT', () => {
  reader.close().then(() => process.exit(0));
});

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
