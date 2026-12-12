# Cliente BCM2 em JavaScript/Node.js

Esta versão usa somente JavaScript e Node.js. Os arquivos Python existentes não foram alterados.

## Arquivos

| Arquivo | Função |
| --- | --- |
| `bcm2_plc.js` | Biblioteca do protocolo BCM2, CRC-16, TCP, UDP e transporte serial opcional. |
| `ler_clp.js` | CLI para leitura, escrita e sincronização de relógio. |
| `nodered_bcm2_flow_js.json` | Fluxo Node-RED que executa `ler_clp.js` em vez de Python. |
| `package.json` | Metadados e comando de validação do projeto Node.js. |

## Requisitos

- Node.js 18 ou superior.
- Rede alcançando o CLP ou conversor Ethernet.
- Para serial, execute `npm install`; a dependência `serialport` é opcional.

## Validação

```powershell
npm test
```

## CLI

Leitura padrão:

```powershell
node ler_clp.js --json
```

Leitura de 4 Words:

```powershell
node ler_clp.js --ip 10.128.19.233 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json
```

Escrita:

```powershell
node ler_clp.js --ip 10.128.19.233 --port 501 --id 1 --write --type word --addr 0x9528 --values 500 --json
```

Sincronização do relógio:

```powershell
node ler_clp.js --ip 10.128.19.233 --port 501 --id 1 --write --type clock --json
```

Use `--udp` para UDP/IP. Use `--loop <segundos>` para leitura contínua.

## Node-RED

1. Importe `nodered_bcm2_flow_js.json` pelo menu **Import** do Node-RED.
2. Confirme o comando dos nós `exec`:
   ```text
   node "E:\Curso Elipse\BCM2_MasterSlave\ler_clp.js"
   ```
3. Se o Node.js estiver no `PATH`, o comando pode ser apenas `node`.
4. Faça o deploy e execute os injects.

Os parâmetros continuam sendo enviados pelas propriedades `msg`, como no fluxo Python.
