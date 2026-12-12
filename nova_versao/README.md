# BCM2 Mestre-Escravo — versão corrigida

Implementações em **Node.js** e **Python** do protocolo BCM2 (equivalente à
`BCM2_MasterSlave.dll` v3.0.7), com as correções de segurança, integridade e
robustez identificadas na avaliação. Os arquivos originais estão preservados em
`../original/`.

## Estrutura

```text
BCM2_Protocol/
├── original/                   # versão avaliada, intocada
│   ├── NodeJs/
│   ├── Python/
│   └── LEIA-ME.md
├── nova_versao/
│   ├── README.md               # este arquivo
│   ├── NodeJs/
│   │   ├── bcm2_plc.js         # biblioteca
│   │   ├── ler_clp.js          # CLI
│   │   ├── nodered_bcm2_flow_js.json
│   │   ├── package.json
│   │   ├── README_JS.md
│   │   └── test/bcm2.test.js
│   ├── Python/
│   │   ├── bcm2_plc.py
│   │   ├── ler_clp.py
│   │   ├── nodered_bcm2_flow.json
│   │   ├── README.md
│   │   └── test/test_bcm2.py
│   ├── testes/vetores_conformidade.json   # vetores dourados compartilhados
│   ├── ferramentas/gerar_fluxos.js        # regenera os dois fluxos
│   └── exemplos/                          # tags.json + clps.json (inventário)
└── .gitignore
```

## Resumo das correções

| # | Risco / problema (original) | Correção aplicada | Onde |
| --- | --- | --- | --- |
| 1 | **Injeção de comando → RCE** no host do Node-RED (`exec` + `useSpawn:false` + `addpay` com dados de `msg`) | `useSpawn: "true"` (sem shell) **e** validação estrita no nó de função: IP IPv4 numérico, enums, inteiros com faixa. Nenhum texto livre chega à linha de comando | fluxos |
| 2 | `Object.assign(msg, msg.payload)` copiava campos arbitrários (sobrescrita de `payload`, protótipo) | Acesso somente por chaves conhecidas, sem merge cego | fluxos |
| 3 | Escrita no CLP sem política: qualquer endereço/valor, sem confirmação | `writesAllowed`/`writes_allowed` **desabilitado por padrão** na biblioteca; faixas de escrita opcionais; tabela de tags com `access`/`min`/`max`; verificação pós-escrita | bibliotecas + CLI |
| 4 | `addr`/`values` truncados silenciosamente (`& 0xFFFF`) → escrita no endereço errado | Validação de faixa por tipo (porta 0..255, memória 0..65535, words 1..124, bytes 1..248) e rejeição de valores fora da faixa | bibliotecas + CLI |
| 5 | Resposta não correlacionada (eco atrasado virava dado do endereço atual) | `transceive` valida `FUNC` e `PLC_ADDR`; divergência gera `BCM2ResponseMismatchError` e é retentada | bibliotecas |
| 6 | Resposta de UDP aceita de qualquer origem (falsificação de dados) | UDP "conectado" (`connect`) + checagem de `rinfo`; bind restrito ao peer | bibliotecas |
| 7 | Conexão TCP sem timeout (podia travar ~21 s) | Timeout também na fase de `connect` | JS |
| 8 | `serialport` v12 recebia `"n"/"e"/"o"` (paridade inválida) | Mapeamento `N→none`, `E→even`, `O→odd`, etc. | JS |
| 9 | `0x05` espúrio abortava a leitura (ruído RS-485) | Ressincronização tolerante por par `05 64` com limite de bytes | bibliotecas |
| 10 | Retry só em timeout; erro de CRC não era retentado | Retry em timeout, CRC e resposta divergente (`retryOnCrc`) | bibliotecas |
| 11 | Concorrência corrompia o stream (waiters LIFO, sem lock) | Fila FIFO + mutex (JS) / `RLock` (Python) | bibliotecas |
| 12 | Buffer de recepção sem limite | Limite de 64 KiB com erro explícito | bibliotecas |
| 13 | CLI Python quebrado (`from Python.bcm2_plc` sem pacote) | Import direto `from bcm2_plc` com fallback para uso como pacote | Python |
| 14 | Envelope expunha IP/porta e misturava timezone UTC/local | `schema_version`, timestamp sempre UTC (`Z`), `--redact` para ocultar IP/porta (usado nos fluxos) | CLIs |
| 15 | `--loop` morria na primeira falha e nunca reconectava | Reconexão automática com intervalo, mantendo o monitoramento | CLIs |
| 16 | `timer: 5s` do exec matava leituras legítimas (timeout×retries) | `timer: 30s`; saída `rc` ligada a switch; `catch` para erros de parse | fluxos |
| 17 | `npm test` só fazia `node --check` | 39 testes Node + 26 testes Python, incluindo validação dos próprios fluxos | testes |
| 18 | `__pycache__`, IP real e caminho com usuário versionados | Pastas organizadas, `.gitignore`, `--redact`, paths sem usuário nos fluxos | repo |

## Mudanças de contrato (atenção)

1. **Escrita exige opt-in na biblioteca.**
   ```js
   new BCM2Client(transport, { writesAllowed: true, allowedAddressRanges: [[0x9000, 0x9FFF]] })
   ```
   ```python
   BCM2Client(transport, writes_allowed=True, allowed_address_ranges=[(0x9000, 0x9FFF)])
   ```
   Sem isso, `write_*` lança `BCM2WriteDeniedError` / `BCM2WriteDeniedError`.
2. **Valores não são mais truncados.** `70000` em uma Word agora é erro, não `4464`.
3. **JSON**: `schema_version: 1`, `timestamp` UTC com `Z`, `tag`, e com `--redact`
   os campos `ip`/`port` vêm `null`. Erro de política usa exit code **4**
   (`WRITE_DENIED`), além dos já existentes 1/2/3.
4. **Python**: `python ler_clp.py` volta a funcionar (import corrigido).
5. **Fluxos Node-RED** usam IDs prefixados (`js_bcm2_*`, `py_bcm2_*`), portanto
   podem ser importados juntos no mesmo Node-RED.

## Uso rápido

> **Em planta com vários CLPs, informe sempre `--ip`, `--port` e `--id`.**
> Os valores padrão (`10.128.19.233:501`, ID 1) servem apenas para teste e podem
> apontar para o CLP errado.

### Node.js

```powershell
cd nova_versao\NodeJs

# CLP 1 em 10.128.19.231:501
node ler_clp.js --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json --redact

# CLP 3 em 10.128.19.233:502 (conversor em outra porta)
node ler_clp.js --ip 10.128.19.233 --port 502 --id 3 --type words --addr 0x9528 --count 4 --json --redact

# Escrita com conferência de leitura — CLP 2
node ler_clp.js --ip 10.128.19.232 --port 501 --id 2 --write --type word --addr 0x9528 --values 500 --verify --redact --json

# Simulação (não envia nada) — CLP 15
node ler_clp.js --ip 10.128.19.245 --port 501 --id 15 --write --type word --addr 0x9528 --values 500 --dry-run --json

# Tag: plc_id vem da tabela; IP/porta continuam na chamada
node ler_clp.js --ip 10.128.19.232 --port 501 --tags ..\exemplos\tags.json --tag setpoint_nivel --write --values 50 --json

npm test
```

### Python

```powershell
cd nova_versao\Python

# CLP 1 em 10.128.19.231:501
python ler_clp.py --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json --redact

# CLP 3 em 10.128.19.233:502
python ler_clp.py --ip 10.128.19.233 --port 502 --id 3 --type words --addr 0x9528 --count 4 --json --redact

# Escrita com conferência — CLP 2
python ler_clp.py --ip 10.128.19.232 --port 501 --id 2 --write --type word --addr 0x9528 --values 500 --verify --redact --json

# Simulação — CLP 15
python ler_clp.py --ip 10.128.19.245 --port 501 --id 15 --write --type word --addr 0x9528 --values 500 --dry-run --json

# Tag: plc_id vem da tabela; IP/porta continuam na chamada
python ler_clp.py --ip 10.128.19.232 --port 501 --tags ..\exemplos\tags.json --tag setpoint_nivel --write --values 50 --json

python -m unittest discover -s test -v
```

## Vários CLPs na mesma planta (ex.: 15)

Cada CLP tem a sua combinação de **IP + porta + ID**. A porta é a do
CLP/conversor (501, 502, 4001… conforme o equipamento) e o ID é o endereço BCM2
(`1..126`) naquele barramento. O mesmo ID pode existir em IPs diferentes — vale
o par `--ip`/`--port` + `--id`.

| CLP | `--ip` | `--port` | `--id` | Observação |
| --- | --- | --- | --- | --- |
| ETA 1 — Mestre | `10.128.19.231` | `501` | `1` | exemplo |
| ETA 1 — Escravo | `10.128.19.232` | `501` | `2` | exemplo |
| Elevatória 1 | `10.128.19.233` | `502` | `3` | conversor em 502 |
| ETA 2 | `10.128.19.234` | `501` | `1` | ID repetido em outro IP |
| Poço 1 | `10.128.19.235` | `501` | `4` | exemplo |
| … | … | … | … | até o 15º CLP |

Parâmetros que normalmente mudam por CLP:

| Parâmetro | Muda por CLP? | Exemplo |
| --- | --- | --- |
| `--ip` | sim | `10.128.19.231` |
| `--port` | sim (conversor) | `501`, `502`, `4001` |
| `--id` | sim (BCM2) | `1..126` |
| `--type` / `--addr` / `--count` | sim (memória) | `words` / `0x9528` / `4` |
| `--timeout` / `--retries` | pode | `2` / `2` |
| `--loop` | pode | `2` |
| `--udp` | pode | TCP (padrão) ou UDP por equipamento |

### Inventário + laço (recomendado para 15 CLPs)

Use `exemplos/clps.json` como inventário:

```json
{
  "clps": [
    { "nome": "ETA 1 - Mestre",  "ip": "10.128.19.231", "port": 501, "id": 1, "udp": false },
    { "nome": "ETA 1 - Escravo", "ip": "10.128.19.232", "port": 501, "id": 2, "udp": false },
    { "nome": "Elevatoria 1",    "ip": "10.128.19.233", "port": 502, "id": 3, "udp": false }
  ]
}
```

O campo `udp` (opcional) indica o transporte daquele CLP; `false`/ausente = TCP.

PowerShell (Node.js):

```powershell
cd nova_versao\NodeJs
(Get-Content ..\exemplos\clps.json -Raw | ConvertFrom-Json).clps | ForEach-Object {
    $params = @(
        "--ip", $_.ip, "--port", $_.port, "--id", $_.id,
        "--type", "words", "--addr", "0x9528", "--count", "4",
        "--timeout", "2", "--retries", "2", "--json", "--redact"
    )
    if ($_.udp) { $params += "--udp" }
    node ler_clp.js @params
}
```

PowerShell (Python):

```powershell
cd nova_versao\Python
(Get-Content ..\exemplos\clps.json -Raw | ConvertFrom-Json).clps | ForEach-Object {
    $params = @(
        "--ip", $_.ip, "--port", $_.port, "--id", $_.id,
        "--type", "words", "--addr", "0x9528", "--count", "4",
        "--timeout", "2", "--retries", "2", "--json", "--redact"
    )
    if ($_.udp) { $params += "--udp" }
    python ler_clp.py @params
}
```

Bash/Linux:

```bash
for alvo in "10.128.19.231:501:1" "10.128.19.232:501:2" "10.128.19.233:502:3"; do
  IFS=: read -r ip port id <<< "$alvo"
  python ler_clp.py --ip "$ip" --port "$port" --id "$id" \
      --type words --addr 0x9528 --count 4 --json --redact
done
```

Monitoração contínua de um CLP (um processo por CLP, conexão mantida):

```powershell
node ler_clp.js --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --loop 2 --json
```

> **Concorrência:** muitos CLPs/conversores aceitam **uma** conexão TCP por vez.
> Rodar 15 leituras simultâneas no mesmo conversor causa timeout. Se cada CLP tem
> IP próprio, o laço sequencial acima é seguro; para paralelizar, limite a
> concorrência e nunca dispare duas chamadas no mesmo `ip:porta`.

### Node-RED com vários CLPs

Cada CLP pode ser um `inject` (ou `change`) com os seus dados, por exemplo:

```json
{
  "ip": "10.128.19.233",
  "port": 502,
  "id": 3,
  "type": "words",
  "addr": "0x9528",
  "count": 4
}
```

O nó “Validar + montar …” relê `ip`/`port`/`id` a cada mensagem, então o mesmo
fluxo atende os 15 CLPs. Para muitos CLPs, use uma tabela no `flow`/`global`
context e um `split` que injeta um objeto por CLP.

### Tags com `plc_id`

A tabela de tags guarda `plc_id` (e tipo/endereço/faixa), mas **não** guarda IP e
porta — eles continuam na chamada:

```json
{
  "tags": {
    "setpoint_eta1": { "plc_id": 1, "type": "word", "address": "0x9528", "access": "rw", "min": 0, "max": 1000 },
    "setpoint_eta2": { "plc_id": 1, "type": "word", "address": "0x9528", "access": "rw", "min": 0, "max": 1000 }
  }
}
```

```powershell
node ler_clp.js --ip 10.128.19.231 --port 501 --tags ..\exemplos\tags.json --tag setpoint_eta1 --write --values 50 --json
node ler_clp.js --ip 10.128.19.234 --port 501 --tags ..\exemplos\tags.json --tag setpoint_eta2 --write --values 50 --json
```

Se a tag não tiver `plc_id`, vale o `--id` da linha de comando.


## Tabela de tags

Arquivo JSON (`exemplos/tags.json`):

```json
{
  "tags": {
    "setpoint_nivel": {
      "plc_id": 1,
      "type": "word",
      "address": "0x9528",
      "access": "rw",
      "min": 0,
      "max": 1000
    },
    "medidas_processo": {
      "plc_id": 1,
      "type": "words",
      "address": "0x9600",
      "count": 4,
      "access": "r"
    }
  }
}
```

Regras aplicadas:

* `access` sem `w` (`r`, `ro`) → escrita negada (exit 4).
* `min`/`max` fora da faixa → escrita negada (exit 4).
* `count`/`type`/`address` são validados como no CLI.
* Endereços e valores continuam validados mesmo sem tabela.

## Fluxos Node-RED

1. Importe `NodeJs/nodered_bcm2_flow_js.json` e/ou `Python/nodered_bcm2_flow.json`.
2. Ajuste o caminho absoluto no nó `exec` (os arquivos já apontam para
   `D:\GitHub\BCM2_Protocol\nova_versao\...`).
3. Faça o deploy e use os injects.

O que mudou nos fluxos:

* `useSpawn: "true"` → não há `cmd.exe`, portanto não há interpretação de
  `&`, `|`, `>` mesmo que um valor malicioso passe.
* Ainda assim, **não ligue um inject/HTTP-in diretamente ao `exec`**: use sempre
  o nó “Validar + montar …”. A validação é a segunda barreira.
* `--redact` está sempre presente: os debug nodes não mostram IP/porta.
* Saída `rc` ligada a um `switch` e nós `catch` para falhas de JSON.
* `timer: 30` (compatível com `timeout × (retries+1)`).

> O protocolo BCM2 **não tem autenticação nem criptografia**. Controle de acesso
> é responsabilidade da rede: segmente o CLP em VLAN OT, restrinja a porta 501
> por ACL e habilite `adminAuth`/HTTPS no Node-RED. Veja o checklist abaixo.

## Checklist de exposição de dados

- [ ] Node-RED com `adminAuth` (hash), HTTPS e sem `httpNode` público para escrita.
- [ ] Porta 501 acessível apenas do host de integração (ACL/firewall), nunca da internet.
- [ ] Escritas apenas por `--tags`/`--tag` com `access: "rw"` e `min/max` definidos.
- [ ] `--redact` em qualquer saída que vá para log, dashboard ou API externa.
- [ ] Debug nodes de erro revisados; `console: false`; retenção curta de log.
- [ ] `--verify` (padrão) mantido em produção; divergência deve gerar alarme.
- [ ] Auditoria: registrar tag, valor anterior/novo, usuário e horário fora do CLP.
- [ ] Revisar `Programas BCM/`, planilhas e `Dados.mdb`: não versionar dados de planta.

## Testes

As duas suítes usam os mesmos vetores (`testes/vetores_conformidade.json`):

* CRC-16/MODBUS, quadros de leitura/escrita/relógio/SOE;
* correlação de resposta, retry de timeout/CRC, ressincronização;
* escrita negada, faixa permitida, serialização concorrente;
* CLI: faixas, valores, tags, verificação, envelope/redação.

## Limitação conhecida (não implementada)

A arquitetura recomendada de **gateway com conexão persistente + autenticação**
(HTTP/MQTT local, um único processo mantendo o socket aberto) não foi incluída,
por mudar o modelo de implantação. Os fluxos continuam um processo por mensagem
(agora seguros e com `timer` adequado). Para alta frequência, importe
`BCM2Client` em um serviço próprio usando `--loop` como referência de reconexão.

## Rollback

Os originais estão em `../original/NodeJs` e `../original/Python`. Para comparar:

```powershell
git diff --no-index original/NodeJs/bcm2_plc.js nova_versao/NodeJs/bcm2_plc.js
```
