# BCM2 em Python — versão corrigida

Biblioteca + CLI para o protocolo **BCM2 Mestre-Escravo** (CLPs BCM). A versão
original está em `../../original/Python/`.

## Arquivos

| Arquivo | Função |
| --- | --- |
| `bcm2_plc.py` | Protocolo, CRC-16/MODBUS, transportes TCP/UDP/Serial e `BCM2Client`. |
| `ler_clp.py` | CLI de leitura/escrita/relógio, com validação, tags e JSON. |
| `nodered_bcm2_flow.json` | Fluxo Node-RED (3 execs seguros + catch + rc). |
| `test/test_bcm2.py` | 26 testes (`unittest`). |

## Requisitos

- Python 3.10+ (testado em 3.13).
- `pyserial` apenas para `SerialTransport`: `pip install pyserial`.
- TCP/UDP usam somente a biblioteca padrão.

## Import

O import foi corrigido. Funciona das duas formas:

```powershell
python ler_clp.py            # execução direta
python -m Python.ler_clp     # execução como pacote (a partir da raiz)
```

```python
from bcm2_plc import BCM2Client, TcpTransport   # no diretório Python/
```

## Segurança por padrão

* `writes_allowed=False`: escrita precisa de opt-in explícito.
* `allowed_address_ranges` restringe os endereços graváveis.
* Valores e endereços validados (sem truncamento em 16 bits).
* Resposta correlacionada com `FUNC` + `PLC_ADDR`.
* UDP conectado (descarta datagramas de outra origem).
* `RLock` serializa o acesso (uso concorrente seguro).

## API

```python
from bcm2_plc import BCM2Client, TcpTransport

with BCM2Client(
    TcpTransport("10.128.19.233", port=501, timeout=2.0),
    writes_allowed=True,
    allowed_address_ranges=[(0x9000, 0x9FFF)],
) as plc:
    valor = plc.read_word(plc_addr=1, addr=0x9528)
    plc.write_word(plc_addr=1, addr=0x9528, value=500)
    assert plc.read_word(1, 0x9528) == 500
    plc.sync_clock(1)
```

Métodos: `read_port`, `write_port`, `read_char`, `write_char`, `read_word`,
`write_word`, `read_ram_bytes`, `write_ram_bytes`, `read_ram_words`,
`write_ram_words`, `read_eeprom_bytes`, `read_isi_bytes`, `write_isi_bytes`,
`read_digital_events`, `sync_clock`, `transceive`.

Exceções: `BCM2TimeoutError`, `BCM2CrcError`, `BCM2ProtocolError`
(`status_code`), `BCM2ResponseMismatchError`, `BCM2WriteDeniedError`.

## CLI

```text
--ip --port --id --udp --timeout --retries
--type --addr --count --write --values --verify/--no-verify --dry-run
--tags --tag --redact --strict-char-len
--loop --debug --json
```

Exit codes: `0` ok, `1` BCM2, `2` socket, `3` argumento, `4` escrita negada.

```powershell
# CLP 1 — 10.128.19.231:501
python ler_clp.py --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json --redact

# CLP 3 — 10.128.19.233:502 (conversor em outra porta)
python ler_clp.py --ip 10.128.19.233 --port 502 --id 3 --type words --addr 0x9528 --count 4 --json --redact

# Escrita com conferência — CLP 2
python ler_clp.py --ip 10.128.19.232 --port 501 --id 2 --write --type word --addr 0x9528 --values 500 --verify --redact --json

# Monitoração contínua — CLP 15
python ler_clp.py --ip 10.128.19.245 --port 501 --id 15 --type words --addr 0x9528 --count 4 --loop 2 --json

# Simulação (não envia nada) — CLP 1
python ler_clp.py --ip 10.128.19.231 --port 501 --id 1 --write --type word --addr 0x9528 --values 500 --dry-run --json

# Tag: plc_id vem da tabela; IP/porta continuam na chamada
python ler_clp.py --ip 10.128.19.232 --port 501 --tags ..\exemplos\tags.json --tag setpoint_nivel --write --values 50 --json
```

Para **15 CLPs**, use o inventário `../exemplos/clps.json` e um laço (um
processo por CLP, cada um com o seu `ip`/`port`/`id`):

```powershell
(Get-Content ..\exemplos\clps.json -Raw | ConvertFrom-Json).clps | ForEach-Object {
    python ler_clp.py --ip $_.ip --port $_.port --id $_.id --type words --addr 0x9528 --count 4 --json --redact
}
```

Se algum CLP usar UDP, acrescente `--udp` na chamada (o inventário `clps.json`
tem o campo `udp` para o seu script decidir).

> Sempre passe `--ip`, `--port` e `--id` explicitamente em produção. Os defaults
> (`10.128.19.233:501`, ID 1) são apenas para teste.

## Envelope JSON

```json
{
  "schema_version": 1,
  "ok": true,
  "timestamp": "2026-12-12T15:55:33.938Z",
  "protocol": "tcp",
  "plc_id": 1,
  "ip": "10.128.19.233",
  "port": 501,
  "tag": null,
  "results": [
    {
      "type": "words",
      "address": 38184,
      "address_hex": "0x9528",
      "count": 4,
      "values": [111, 222, 333, 444]
    }
  ],
  "error": null
}
```

* `timestamp` é sempre UTC (`Z`).
* `--redact` → `ip`/`port` = `null` e IP removido das mensagens de erro.
* Escrita com `--verify`: campo `verified` e, se divergir,
  `error.code = "VERIFY_MISMATCH"` + exit 1.

## Testes

```powershell
python -m unittest discover -s test -v
```

Usam os mesmos vetores dourados da versão Node (`../testes/vetores_conformidade.json`).

## Node-RED

Importe `nodered_bcm2_flow.json`, ajuste o caminho no nó `exec` e faça deploy.
Execs em `useSpawn: "true"` (sem shell), argumentos validados e `--redact`.
Regerar fluxos: `node ../ferramentas/gerar_fluxos.js`.

new