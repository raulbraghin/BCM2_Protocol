# Cliente BCM2 em Node.js — versão corrigida

Biblioteca + CLI para o protocolo **BCM2 Mestre-Escravo** (CLPs BCM), equivalentes
à `BCM2_MasterSlave.dll` v3.0.7. A versão original está em
`../../original/NodeJs/`.

## Arquivos

| Arquivo | Função |
| --- | --- |
| `bcm2_plc.js` | Protocolo, CRC-16/MODBUS, transportes TCP/UDP/Serial e `BCM2Client`. |
| `ler_clp.js` | CLI de leitura/escrita/relógio, com validação, tags e JSON. |
| `nodered_bcm2_flow_js.json` | Fluxo Node-RED (3 execs seguros + catch + rc). |
| `test/bcm2.test.js` | 27 testes de protocolo/CLI (`node:test`). |
| `test/fluxo.test.js` | 12 testes dos fluxos (spawn, validação, injeção). |
| `package.json` | Scripts `test`, `start` e `fluxos`. |

## Requisitos

- Node.js 18+ (testado em v24).
- Rede alcançando o CLP/conversor.
- `serialport` é opcional: `npm install`.

## Segurança por padrão

* `writesAllowed` é **false**. Escrita precisa ser habilitada explicitamente.
* `allowedAddressRanges` limita onde é permitido escrever.
* Endereços e valores são validados; nada é truncado silenciosamente.
* Resposta é correlacionada com `FUNC` + `PLC_ADDR` da requisição.
* UDP usa socket conectado (descarta datagramas de outra origem).
* Buffer de RX limitado a 64 KiB.

## API

```js
const {
    BCM2Client, BCM2WriteDeniedError, TcpTransport,
} = require("./bcm2_plc");

const transport = new TcpTransport("10.128.19.233", 501, 2);
const client = new BCM2Client(transport, {
    retries: 2,
    writesAllowed: true,
    allowedAddressRanges: [[0x9000, 0x9FFF]],
});

await client.open();
try {
    const valor = await client.readWord(1, 0x9528);
    await client.writeWord(1, 0x9528, 500);
    const conferido = await client.readWord(1, 0x9528); // 500
    await client.syncClock(1);
} finally {
    await client.close();
}
```

Métodos: `readPort`, `writePort`, `readChar`, `writeChar`, `readWord`,
`writeWord`, `readRamBytes`, `writeRamBytes`, `readRamWords`, `writeRamWords`,
`readEepromBytes`, `readIsiBytes`, `writeIsiBytes`, `readDigitalEvents`,
`syncClock`, `transceive`.

Exceções: `BCM2TimeoutError`, `BCM2CrcError`, `BCM2ProtocolError` (com
`statusCode`), `BCM2ResponseMismatchError`, `BCM2WriteDeniedError`.

## CLI

```text
--ip --port --id --udp --timeout --retries
--type --addr --count --write --values --verify/--no-verify --dry-run
--tags --tag --redact --strict-char-len
--loop --debug --json --help
```

Exit codes: `0` ok, `1` erro BCM2, `2` socket, `3` argumento, `4` escrita negada.

Exemplos:

```powershell
# CLP 1 — 10.128.19.231:501
node ler_clp.js --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json --redact

# CLP 3 — 10.128.19.233:502 (conversor em outra porta)
node ler_clp.js --ip 10.128.19.233 --port 502 --id 3 --type words --addr 0x9528 --count 4 --json --redact

# Escrita com conferência — CLP 2
node ler_clp.js --ip 10.128.19.232 --port 501 --id 2 --write --type word --addr 0x9528 --values 500 --verify --redact --json

# Monitoração contínua — CLP 15
node ler_clp.js --ip 10.128.19.245 --port 501 --id 15 --type words --addr 0x9528 --count 4 --loop 2 --json

# Simulação (não envia nada) — CLP 1
node ler_clp.js --ip 10.128.19.231 --port 501 --id 1 --write --type word --addr 0x9528 --values 500 --dry-run --json

# Tag: plc_id vem da tabela; IP/porta continuam na chamada
node ler_clp.js --ip 10.128.19.232 --port 501 --tags ..\exemplos\tags.json --tag setpoint_nivel --write --values 50 --json
```

Para **15 CLPs**, use o inventário `../exemplos/clps.json` e um laço (um
processo por CLP, cada um com o seu `ip`/`port`/`id`):

```powershell
(Get-Content ..\exemplos\clps.json -Raw | ConvertFrom-Json).clps | ForEach-Object {
    node ler_clp.js --ip $_.ip --port $_.port --id $_.id --type words --addr 0x9528 --count 4 --json --redact
}
```

Se algum CLP usar UDP, acrescente `--udp` na chamada (o inventário `clps.json`
tem o campo `udp` para o seu script decidir).

> Sempre passe `--ip`, `--port` e `--id` explicitamente em produção. Os defaults
> (`10.128.19.233:501`, ID 1) são apenas para teste.

Sem `--addr`, usa `DEFAULT_READS` (`words`, `0x9528`, 4).

### Envelope JSON

```json
{
  "schema_version": 1,
  "ok": true,
  "timestamp": "2026-12-12T15:55:34.727Z",
  "protocol": "tcp",
  "plc_id": 1,
  "ip": "10.128.19.233",
  "port": 501,
  "tag": null,
  "results": [{ "type": "word", "values": [500], "verified": true }],
  "error": null
}
```

Com `--redact`, `ip` e `port` são `null`. Em falha de conferência:
`"error": { "code": "VERIFY_MISMATCH", ... }` e exit 1.

## Testes

```powershell
npm test
```

Cobrem vetores dourados (CRC/quadros/SOE), correlação de resposta, retry de
timeout/CRC, dessincronização, escrita negada/faixas, concorrência, paridade
serial e validações do CLI/tags.

## Node-RED

Importe `nodered_bcm2_flow_js.json`, ajuste o caminho no nó `exec` e faça deploy.
Os execs usam `useSpawn: "true"` (sem shell) e recebem apenas argumentos
validados. Não conecte injects diretamente ao exec.

Regerar fluxos após mudanças:

```powershell
npm run fluxos
```
