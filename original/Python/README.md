# Comunicação BCM2 Mestre-Escravo em Python

Implementação em Python do protocolo **BCM2 Mestre-Escravo** para comunicação com CLPs da marca **BCM** (equivalente à comunicação da `BCM2_MasterSlave.dll` v3.0.7), com cliente CLI padronizado em **JSON** para integração com sistemas externos.

## Arquivos

| Arquivo | Função |
| --- | --- |
| [`bcm2_plc.py`](bcm2_plc.py) | Biblioteca principal: enquadramento BCM2, CRC-16, transportes `TcpTransport`, `UdpTransport` e `SerialTransport`, além da classe `BCM2Client`. |
| [`ler_clp.py`](ler_clp.py) | Script CLI pronto para leitura e escrita pontual ou contínua, com saída em texto legível ou **JSON padrão (`--json`)**. |
| [`nodered_bcm2_flow.json`](nodered_bcm2_flow.json) | Fluxo pronto para importar no **Node-RED** (`Menu -> Import`) com leitura, escrita e sincronização de relógio. |

## Pré-requisitos

* **Python 3.10+** (TCP/IP e UDP/IP funcionam apenas com a biblioteca padrão).
* **`pyserial`** (necessário apenas se você usar `SerialTransport` via porta COM/RS-232/RS-485):
  ```powershell
  pip install pyserial
  ```

---

## Configuração no Node-RED

### 1. Instalação e importação

1. Instale o Python 3.10 ou superior no computador que executará o Node-RED.
2. Confirme o caminho do executável. Exemplo no Windows:
   ```powershell
   py --version
   py -c "import sys; print(sys.executable)"
   ```
3. Abra o Node-RED no navegador e use **Menu -> Import -> Select a file to import**.
4. Selecione `nodered_bcm2_flow.json`.
5. Abra o nó **ler_clp.py (Leitura)** e confira o campo `Command`. Ele deve apontar para `ler_clp.py` no computador do Node-RED.
6. Faça o mesmo nos nós **ler_clp.py (Escrita)** e **ler_clp.py (Relógio)**.
7. Clique em **Deploy**.

Se o Node-RED estiver no Windows e o Python estiver no PATH, o comando pode ser somente `python`. Se estiver em outro computador, copie a pasta do projeto para esse computador ou ajuste o caminho absoluto.

### 2. Informe o CLP e os parâmetros

Os nós de leitura, escrita e relógio recebem propriedades de `msg`. Elas podem ser definidas por um nó `inject`, `change`, `function`, HTTP ou outro fluxo anterior.

| Propriedade | Padrão | Uso |
| --- | --- | --- |
| `msg.ip` | `10.128.19.233` | IP alcançável pelo Node-RED na rede local. |
| `msg.port` | `501` | Porta TCP/UDP configurada no CLP ou conversor. |
| `msg.id` | `1` | ID BCM2, de `1` a `126`. |
| `msg.protocol` | `tcp` | Use `tcp` ou `udp`. |
| `msg.type` | `words` na leitura; `word` na escrita | Tipo de memória. |
| `msg.addr` | `0x9528` | Endereço inicial decimal ou hexadecimal. |
| `msg.count` | `4` | Quantidade de valores na leitura. |
| `msg.values` | enviado no `msg.payload` ou em `msg.values` | Um valor ou lista de valores para escrita. |
| `msg.timeout` | `2` | Timeout em segundos. |
| `msg.retries` | `2` | Quantidade de retentativas. |

### 3. Executar uma leitura

Configure um nó `inject` com:

* **Payload:** JSON
* **Conteúdo:**

```json
{
  "ip": "10.128.19.233",
  "port": 501,
  "id": 1,
  "protocol": "tcp",
  "type": "words",
  "addr": "0x9528",
  "count": 4,
  "timeout": 2,
  "retries": 2
}
```

Depois, ligue o `inject` ao nó **Montar args Leitura**. O resultado será exibido no nó **Valores Lidos** e terá:

```json
{
  "0": 111,
  "1": 222,
  "2": 333,
  "3": 444
}
```

O conteúdo real aparece em formato de array, por exemplo `[111, 222, 333, 444]`.

Também é possível usar propriedades separadas. Por exemplo, adicione um nó `change` antes da leitura:

* `msg.ip = 192.168.1.50`
* `msg.port = 501`
* `msg.id = 1`
* `msg.protocol = tcp`
* `msg.type = words`
* `msg.addr = 0x9528`
* `msg.count = 4`

Não dispare várias leituras ou escritas simultaneamente no mesmo CLP/conversor TCP. Muitos equipamentos permitem apenas uma conexão ativa.

### 4. Executar uma escrita

Para escrever uma única Word, configure um nó `inject` com:

* **Payload:** JSON
* **Conteúdo:**

```json
{
  "ip": "10.128.19.233",
  "port": 501,
  "id": 1,
  "protocol": "tcp",
  "type": "word",
  "addr": "0x9528",
  "values": 500
}
```

Depois, conecte ao nó **Montar args Escrita**.

Para escrever várias Words:

```json
{
  "ip": "10.128.19.233",
  "port": 501,
  "id": 1,
  "type": "words",
  "addr": "0x9528",
  "values": [10, 20, 30]
}
```

O nó aceita `msg.values` como número, string ou array. Quando nenhum `msg.values` existir, ele usa o valor de `msg.payload`.

Tipos disponíveis: `word`, `words`, `bytes`, `char`, `port`, `eeprom` e `isi`. A memória `eeprom` é somente leitura.

### 5. Sincronizar o relógio

Conecte um `inject` ao nó **Montar args Relogio** ou use um `inject` com JSON:

```json
{
  "ip": "10.128.19.233",
  "port": 501,
  "id": 1,
  "protocol": "tcp"
}
```

O nó utiliza a hora atual do computador que executa o Node-RED.

### 6. Confirmar e interpretar erros

* **Valores Lidos:** leitura bem-sucedida.
* **Erro Leitura CLP:** timeout, CRC, protocolo ou resposta do CLP.
* **Escrita OK:** escrita concluída.
* **Erro Escrita CLP:** parâmetro ou comunicação inválida.
* **Resultado Relógio:** confirmação da sincronização.

Se o IP `10.128.19.233` não corresponder ao equipamento, substitua-o pelo IP real da rede onde o CLP ou conversor Ethernet está instalado. O endereço é apenas um exemplo privado e não funciona de fora da rede local sem roteamento e regras de firewall adequadas.

## Uso via Linha de Comando (`ler_clp.py`)

### Exemplos rápidos

```powershell
# Uso padrão (conecta em 10.128.19.233:501, ID 1 e executa LEITURAS_PADRAO)
python ler_clp.py

# Ler 4 Words na RAM a partir de 0x9528 (38184 decimal) e devolver JSON
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json

# Ler 1 Word única usando endereço decimal
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --type word --addr 38184 --json

# Ler 10 bytes da RAM com log hexadecimal de TX/RX no stderr
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --type bytes --addr 0x8A00 --count 10 --json --debug

# Leitura contínua a cada 1 segundo (1 linha JSON por leitura no stdout)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --type words --addr 0x9528 --count 4 --loop 1.0 --json

# Escrever 1 Word (123) no endereço 0x9528
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type word --addr 0x9528 --values 123 --json

# Escrever várias Words em sequência a partir de 0x9528
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type words --addr 0x9528 --values 10 20 30 --json
```

### Parâmetros da CLI

| Parâmetro | Padrão | Descrição |
| --- | --- | --- |
| `--ip` | `10.128.19.233` | Endereço IP do CLP ou conversor Ethernet/Serial. |
| `--port` | `501` | Porta TCP/UDP do protocolo BCM2. |
| `--id` | `1` | Endereço do CLP na rede (`1` a `126`, equivalente a `N1`/`B1` no Elipse). |
| `--udp` | `False` | Quando informado, utiliza UDP/IP em vez de TCP/IP. |
| `--type` | `word` | Tipo de memória: `word`, `words`, `bytes`, `char`, `port`, `eeprom`, `isi` ou `clock` (`clock` apenas com `--write`). |
| `--addr` | `None` | Endereço inicial em decimal (ex.: `38184`) ou hexadecimal (ex.: `0x9528`). Se omitido na leitura, usa `LEITURAS_PADRAO`. |
| `--count` | `1` | Quantidade de elementos na leitura para `words` (`1..124`) ou `bytes`/`eeprom`/`isi` (`1..248`). |
| `--write` | `False` | Ativa o modo de **escrita** no CLP (use em conjunto com `--addr` e `--values`). |
| `--values` | `None` | Um ou mais valores para escrita no modo `--write`, separados por espaço ou vírgula (aceita decimal e hex `0x...`). |
| `--timeout` | `2.0` | Tempo máximo de espera por resposta em segundos. |
| `--retries` | `2` | Número de retentativas automáticas em caso de timeout. |
| `--strict-char-len` | `False` | Usa `LEN=4` na função `0x02` (`char`) caso o firmware do CLP rejeite `LEN=3` da DLL original. |
| `--loop` | `0.0` | Intervalo em segundos para leitura contínua (`0` lê uma única vez e encerra). |
| `--debug` | `False` | Imprime os quadros `[TX]` e `[RX]` em hexadecimal no **`stderr`** (não interfere no JSON do `stdout`). |
| `--json` | `False` | Ativa a saída estruturada em JSON padrão no **`stdout`**. |

### Mapeamento de `--type` vs parâmetros do Elipse

| `--type` | Equivalente Elipse | Função Leitura | Função Escrita (`--write`) | Descrição |
| --- | --- | --- | --- | --- |
| `port` | `N2 = 1` | `0x01` | `0x11` | 1 byte (`0..255`) de porta de entrada/saída |
| `char` | `N2 = 2` | `0x02` | `0x12` | 1 byte (`0..255`) de memória |
| `word` | `N2 = 3` | `0x03` | `0x13` | 1 Word de 16 bits sem sinal (*little-endian*) |
| `clock` | `N2 = 10` | — | `0x1C` | Sincroniza o relógio do CLP com a hora do computador |
| `bytes` | `B2 = 5` | `0x05` | `0x15` | Bloco de `1..248` bytes na RAM da CPU |
| `eeprom` | `B2 = 6` | `0x06` | *(somente leitura)* | Bloco de `1..248` bytes na EEPROM |
| `isi` | `B2 = 7` | `0x07` | `0x17` | Bloco de `1..248` bytes na ISI |
| `words` | `B2 = 8` | `0x05` | `0x15` | Bloco de `1..124` Words de 16 bits na RAM da CPU (*little-endian*) |

---

## Como Escrever Dados no CLP

### 1. Escrita via linha de comando (`ler_clp.py --write`)

```powershell
# Escrever 1 Word (valor 500) no endereço 0x9528 (função 0x13)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type word --addr 0x9528 --values 500

# Escrever um bloco de 3 Words na RAM a partir de 0x9528 (função 0x15)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type words --addr 0x9528 --values 10 20 30

# Escrever bytes em hexadecimal na RAM a partir de 0x1000 (função 0x15)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type bytes --addr 0x1000 --values 0xAA 0xBB 0xCC

# Escrever em porta de entrada/saída (função 0x11)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type port --addr 1 --values 0x0F

# Escrever um caractere/byte (função 0x12) ou gravar na área ISI (função 0x17)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type char --addr 0x0100 --values 65
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type isi --addr 0x0200 --values 1 2 3 4

# Sincronizar o relógio do CLP com a hora atual do computador (função 0x1C)
python ler_clp.py --ip 10.128.19.233 --port 501 --id 1 --write --type clock --json
```

> **Observação:** A memória `eeprom` (`B2 = 6`) é **somente leitura** no protocolo BCM2; tentar usar `--write --type eeprom` retorna erro `INVALID_ARGUMENT`.

#### Retorno JSON da escrita (`--write --json`)

```json
{
  "ok": true,
  "ip": "10.128.19.233",
  "port": 501,
  "protocol": "tcp",
  "plc_id": 1,
  "timestamp": "2026-12-12T07:24:10.123456-03:00",
  "results": [
    {
      "action": "write",
      "type": "words",
      "address": 38184,
      "address_hex": "0x9528",
      "count": 3,
      "values": [10, 20, 30],
      "items": [
        {"address": 38184, "address_hex": "0x9528", "value": 10, "hex": "0x000A"},
        {"address": 38186, "address_hex": "0x952A", "value": 20, "hex": "0x0014"},
        {"address": 38188, "address_hex": "0x952C", "value": 30, "hex": "0x001E"}
      ],
      "written": true
    }
  ],
  "error": null
}
```

### 2. Escrita via script Python (`bcm2_plc.py`)

```python
from bcm2_plc import BCM2Client, BCM2Error, TcpTransport

with BCM2Client(TcpTransport("10.128.19.233", port=501, timeout=2.0)) as plc:
    # Escrever 1 Word (16 bits) em 0x9528 e conferir lendo de volta
    plc.write_word(plc_addr=1, addr=0x9528, value=500)
    print("Confirmado:", plc.read_word(plc_addr=1, addr=0x9528))

    # Escrever bloco de Words na RAM (até 124 Words)
    plc.write_ram_words(plc_addr=1, addr=0x9528, values=[10, 20, 30, 40])

    # Escrever bloco de bytes na RAM ou na ISI (até 248 bytes)
    plc.write_ram_bytes(plc_addr=1, addr=0x1000, values=b"\x01\x02\x03\x04")
    plc.write_isi_bytes(plc_addr=1, addr=0x0200, values=b"\xAA\xBB")

    # Escrever em porta de saída ou caractere (1 byte: 0..255)
    plc.write_port(plc_addr=1, port_addr=1, value=0b00001111)
    plc.write_char(plc_addr=1, addr=0x0100, value=65)

    # Sincronizar o relógio do CLP com a hora atual do computador
    plc.sync_clock(plc_addr=1)
```

---

## Contrato de Integração (`--json`)

Quando `--json` é informado:
1. O `stdout` recebe **apenas JSON válido** (1 linha JSON por execução, ou 1 linha JSON por ciclo no modo `--loop` — formato *NDJSON*).
2. Mensagens de diagnóstico (`--debug`) vão exclusivamente para o `stderr`.
3. Mesmo em caso de falha, o script imprime um objeto JSON válido com `"ok": false` e preenche `"error"`.

### Envelope de sucesso (`exit code = 0`)

```json
{
  "ok": true,
  "ip": "10.128.19.233",
  "port": 501,
  "protocol": "tcp",
  "plc_id": 1,
  "timestamp": "2026-12-12T07:14:28.908408-03:00",
  "results": [
    {
      "type": "words",
      "address": 38184,
      "address_hex": "0x9528",
      "count": 4,
      "values": [111, 222, 333, 444],
      "items": [
        {"address": 38184, "address_hex": "0x9528", "value": 111, "hex": "0x006F"},
        {"address": 38186, "address_hex": "0x952A", "value": 222, "hex": "0x00DE"},
        {"address": 38188, "address_hex": "0x952C", "value": 333, "hex": "0x014D"},
        {"address": 38190, "address_hex": "0x952E", "value": 444, "hex": "0x01BC"}
      ]
    }
  ],
  "error": null
}
```

#### Campos de cada item em `results` por tipo

* **`word` / `words` / `char`**: contém `type`, `address`, `address_hex`, `count`, `values` (lista de inteiros) e `items` (cada endereço individual com `address`, `address_hex`, `value` e `hex`).
  * Em `words`, o endereço de cada elemento avança de 2 em 2 bytes (`addr + i * 2`).
* **`bytes` / `eeprom` / `isi`**: contém `type`, `address`, `address_hex`, `count`, `values` (lista de bytes `0..255`) e `hex` (string hexadecimal separada por espaços).
* **`port`**: contém `type`, `address`, `address_hex`, `count`, `values` (`[valor]`) e `binary` (ex.: `"0b00001010"`).

### Envelope de erro (`exit code != 0`)

```json
{
  "ok": false,
  "ip": "10.128.19.233",
  "port": 501,
  "protocol": "tcp",
  "plc_id": 1,
  "timestamp": "2026-12-12T07:14:29.903769-03:00",
  "results": [],
  "error": {
    "code": "SOCKET_ERROR",
    "message": "timed out",
    "winerror": null
  }
}
```

#### Códigos de saída e `error.code`

| Exit Code | `error.code` | Significado |
| --- | --- | --- |
| `0` | `null` | Leitura concluída com sucesso (ou encerrada com Ctrl+C). |
| `1` | `BCM2_TIMEOUT` | Timeout aguardando resposta ou sincronismo do CLP. |
| `1` | `BCM2_CRC_ERROR` | CRC-16 inválido no quadro recebido. |
| `1` | `BCM2_PROTOCOL_ERROR` | Quadro malformado ou CLP retornou erro (bit `0x40` na função; inclui campo opcional `status_code`). |
| `1` | `BCM2_ERROR` | Outro erro da camada BCM2. |
| `2` | `SOCKET_ERROR` | Erro de rede/socket (inclui campo `winerror` quando disponível no Windows). |
| `3` | `INVALID_ARGUMENT` | Parâmetro inválido (ex.: ID fora de `1..126` ou `count` fora do limite). |

---

## Exemplos de Integração em Outros Sistemas

### Python (`subprocess`)

```python
import json
import subprocess
import sys

proc = subprocess.run(
    [
        sys.executable,
        r"E:\Curso Elipse\BCM2_MasterSlave\ler_clp.py",
        "--ip", "10.128.19.233",
        "--port", "501",
        "--id", "1",
        "--type", "words",
        "--addr", "0x9528",
        "--count", "4",
        "--json",
    ],
    capture_output=True,
    text=True,
)

payload = json.loads(proc.stdout)
if payload["ok"]:
    print("Valores:", payload["results"][0]["values"])
else:
    print("Falha:", payload["error"]["code"], payload["error"]["message"])
```

### Node.js (`execFile`)

```javascript
const { execFile } = require("child_process");

execFile(
  "python",
  [
    "E:\\Curso Elipse\\BCM2_MasterSlave\\ler_clp.py",
    "--ip", "10.128.19.233",
    "--port", "501",
    "--id", "1",
    "--type", "words",
    "--addr", "0x9528",
    "--count", "4",
    "--json",
  ],
  (err, stdout) => {
    const resp = JSON.parse(stdout);
    if (resp.ok) {
      console.log("Valores:", resp.results[0].values);
    } else {
      console.error("Erro:", resp.error);
    }
  }
);
```

### PowerShell

```powershell
$json = python "E:\Curso Elipse\BCM2_MasterSlave\ler_clp.py" --ip 10.128.19.233 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json
$resp = $json | ConvertFrom-Json
if ($resp.ok) {
    $resp.results[0].values
} else {
    Write-Error "$($resp.error.code): $($resp.error.message)"
}
```

### C# (.NET)

```csharp
using System.Diagnostics;
using System.Text.Json;

var psi = new ProcessStartInfo("python",
    "\"E:\\Curso Elipse\\BCM2_MasterSlave\\ler_clp.py\" --ip 10.128.19.233 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json")
{
    RedirectStandardOutput = true,
    UseShellExecute = false,
    CreateNoWindow = true
};

using var proc = Process.Start(psi)!;
string stdout = proc.StandardOutput.ReadToEnd();
proc.WaitForExit();

using var doc = JsonDocument.Parse(stdout);
bool ok = doc.RootElement.GetProperty("ok").GetBoolean();
```

---

## Uso Direto da Biblioteca (`bcm2_plc.py`)

Se o sistema integrador for em Python e você quiser manter a conexão aberta (ou realizar escrita, sincronização de relógio e leitura de eventos):

```python
from bcm2_plc import BCM2Client, SerialTransport, TcpTransport

# Via TCP/IP
with BCM2Client(TcpTransport("10.128.19.233", port=501, timeout=2.0)) as plc:
    w = plc.read_word(plc_addr=1, addr=0x9528)
    bloco = plc.read_ram_words(plc_addr=1, addr=0x9528, count=4)
    plc.write_word(plc_addr=1, addr=0x9528, value=123)
    plc.sync_clock(plc_addr=1)

# Via Serial RS-232 / RS-485
with BCM2Client(SerialTransport("COM1", baudrate=9600, timeout=1.0)) as plc:
    eventos = plc.read_digital_events(plc_addr=1, write_ptr_addr=0x8000, read_ptr_addr=0x8002)
```

### Métodos disponíveis em `BCM2Client`

* **Leitura:** `read_port`, `read_char`, `read_word`, `read_ram_bytes`, `read_ram_words`, `read_eeprom_bytes`, `read_isi_bytes`, `read_digital_events`.
* **Escrita:** `write_port`, `write_char`, `write_word`, `write_ram_bytes`, `write_ram_words`, `write_isi_bytes`.
* **Relógio:** `sync_clock` (função `0x1C`).
* **Utilitários SOE:** `decode_soe_time_base(w_low, w_high)` e `encode_soe_time_base(dt)` (base em segundos desde `1998-01-01 00:00:00`, 30 bits).

---

## Resumo Técnico do Protocolo BCM2 no Fio

```text
[0x05] [0x64] [LEN] [FUNC] [PLC_ADDR] [...DATA...] [CRC_LSB] [CRC_MSB]
```

* **Cabeçalho:** `0x05 0x64`
* **`LEN`:** quantidade de bytes de `[FUNC]` até o último byte de `[DATA]` (exclui cabeçalho e CRC).
* **Endereçamento:** endereços de memória e Words são codificados em **16 bits *little-endian*** (`LSB` primeiro, `MSB` depois). Endereços de porta I/O (`0x01`/`0x11`) usam 1 byte.
* **CRC-16:** **CRC-16/MODBUS** (polinômio refletido `0xA001`, valor inicial `0xFFFF`), calculado sobre os bytes a partir de `[FUNC]` (sem `0x05`, `0x64` e `LEN`), enviado em *little-endian*.
* **Erro do CLP:** na resposta, se `(FUNC & 0x40) != 0`, o CLP rejeitou o comando.

## Boas Práticas na Integração

* **Conexão única por CLP/conversor:** muitos CLPs e conversores Ethernet/Serial aceitam apenas **1 conexão TCP simultânea**. Se o Elipse ou outro supervisório já estiver conectado na porta `501`, chamadas paralelas podem falhar com timeout ou `WinError 10054`.
* **Frequência alta de leitura:** se precisar ler várias vezes por segundo, prefira manter a sessão aberta importando `BCM2Client` diretamente ou encapsulando em um serviço HTTP local, em vez de abrir e fechar um processo `ler_clp.py` por leitura.
