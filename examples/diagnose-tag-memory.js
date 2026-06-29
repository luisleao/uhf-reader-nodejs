#!/usr/bin/env node
'use strict';

const { MemoryBank, R200CommandError, R200Reader } = require('../src');

const targetEpc = process.env.TARGET_EPC;
const includeReserved = process.env.INCLUDE_RESERVED === '1';

if (!targetEpc) {
  console.error('Defina TARGET_EPC para diagnosticar a memoria da tag.');
  console.error('Exemplo: TARGET_EPC=E28068940000401A48B898CD node examples/diagnose-tag-memory.js');
  process.exit(2);
}

const reader = new R200Reader({
  port: process.env.R200_PORT || 'usbserial-20320',
  baudRate: Number.parseInt(process.env.R200_BAUD || '115200', 10),
});

const checks = [
  { name: 'EPC:PC', memoryBank: MemoryBank.EPC, startAddress: 1, wordCount: 1 },
  { name: 'EPC:data', memoryBank: MemoryBank.EPC, startAddress: 2, wordCount: 6 },
  { name: 'TID', memoryBank: MemoryBank.TID, startAddress: 0, wordCount: 4 },
  { name: 'USER:first-word', memoryBank: MemoryBank.USER, startAddress: 0, wordCount: 1 },
  { name: 'USER:5-words', memoryBank: MemoryBank.USER, startAddress: 0, wordCount: 5 },
];

if (includeReserved) {
  checks.push({ name: 'RESERVED:first-word', memoryBank: MemoryBank.RESERVED, startAddress: 0, wordCount: 1 });
}

let busy = false;
let done = false;

function describeFailure(error) {
  if (error instanceof R200CommandError) {
    return `0x${error.errorCode.toString(16).padStart(2, '0').toUpperCase()} ${error.message.replace(/^R200 command failed: 0x[0-9A-F]{2} /, '')}`;
  }

  return error.message;
}

reader.on('tag', async (tag) => {
  console.log(`tag EPC=${tag.epc} RSSI=${tag.rssiDbm}dBm`);

  if (busy || done || tag.epc !== targetEpc) {
    return;
  }

  busy = true;
  done = true;

  try {
    console.log(`Diagnostico para EPC=${tag.epc}`);

    for (const check of checks) {
      try {
        const result = await reader.readMemory({
          epc: tag.epc,
          memoryBank: check.memoryBank,
          startAddress: check.startAddress,
          wordCount: check.wordCount,
          resumeInventory: false,
        });
        console.log(`OK   ${check.name} start=${check.startAddress} words=${check.wordCount} data=${result.data}`);
      } catch (error) {
        console.log(`FAIL ${check.name} start=${check.startAddress} words=${check.wordCount} ${describeFailure(error)}`);
      }
    }

    await reader.close();
    process.exit(0);
  } catch (error) {
    console.error(error.stack || error.message);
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
