# uhf-reader-nodejs

Script Node.js para leitura continua de tags UHF usando um leitor R200 pela porta serial.

## Como usar

Instale as dependencias:

```bash
npm install
```

Inicie a leitura no dispositivo informado (`usbserial-20320`):

```bash
npm run read
```

Por padrao o script tenta abrir `/dev/cu.usbserial-20320`, usa baud `115200`, mostra cada EPC no console e grava as leituras em `data/uhf-readings.csv`.

Para customizar:

```bash
node src/read-tags.js --port usbserial-20320 --baud 115200 --csv data/uhf-readings.csv
```

Tambem da para listar as portas detectadas:

```bash
npm run list-ports
```

## Opcoes uteis

- `--mode multi`: usa o comando de polling multiplo `0x27` e reinicia periodicamente para manter a leitura continua.
- `--mode single --poll-interval-ms 250`: envia o single poll `0x22` em loop.
- `--dedupe-ms 1000`: evita registrar o mesmo EPC mais de uma vez por segundo.
- `--lock`: usa lock exclusivo da porta serial.
- `--raw`: mostra o frame serial completo em hexadecimal no console.
- `--verbose`: mostra tambem respostas de erro e frames que nao sao leitura de tag.

O CSV contem: `timestamp`, `epc`, `pc`, `rssi_raw`, `rssi_dbm`, `crc`, `command`, `frame_type`, `read_count` e `raw_frame`.

## Wrapper programatico

O R200 tambem permite ler e gravar memoria de tags. No protocolo, leitura usa o comando `0x39` e escrita usa `0x49` (`Write label data storage area`). A escrita trabalha em words de 16 bits e cada comando grava no maximo 32 words, ou 64 bytes.

Para evitar gravar na tag errada, o wrapper exige um EPC e aplica Select antes de `readMemory` ou `writeMemory`. Se a leitura continua estiver ativa, ele pausa o inventario, faz a operacao e retoma a leitura.

```js
const { MemoryBank, R200Reader } = require('./src');

async function main() {
  const reader = new R200Reader({ port: 'usbserial-20320' });

  reader.on('tag', (tag) => {
    console.log(tag.epc, tag.rssiDbm);
  });

  await reader.open();
  await reader.startInventory({ mode: 'multi' });

  const result = await reader.writeMemory({
    epc: 'AAA100002D5068E60000E030',
    memoryBank: MemoryBank.USER,
    startAddress: 0,
    data: '12345678',
    verify: true,
  });

  console.log(result.verified);
  await reader.close();
}

main().catch(console.error);
```

Tambem ha um exemplo seguro, controlado por variaveis de ambiente:

```bash
TARGET_EPC=AAA100002D5068E60000E030 WRITE_HEX=12345678 npm run example:read-write
```

Se uma gravação retornar `0xB3`, a tag recusou banco/endereco/tamanho. Rode um diagnostico de leitura dos bancos comuns:

```bash
TARGET_EPC=AAA100002D5068E60000E030 npm run example:diagnose
```
