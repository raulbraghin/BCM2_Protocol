"""
Script de leitura e escrita para CLP BCM (protocolo BCM2 Mestre-Escravo).

Configurado por padrão para:
    - IP: 10.128.19.233
    - ID (N1/B1): 1
    - Porta TCP: 501

Exemplos de uso:
    python ler_clp.py
    python ler_clp.py --addr 0x9528 --type word
    python ler_clp.py --addr 0x9528 --type words --count 4 --json
    python ler_clp.py --write --addr 0x9528 --type word --values 123 --json
    python ler_clp.py --write --addr 0x9528 --type words --values 10 20 30 --json
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

try:
    from Python.bcm2_plc import (
        BCM2Client,
        BCM2CrcError,
        BCM2Error,
        BCM2ProtocolError,
        BCM2TimeoutError,
        TcpTransport,
        UdpTransport,
    )
except ModuleNotFoundError:
    # Permite executar diretamente de dentro de original\Python:
    #   python ler_clp.py ...
    from bcm2_plc import (
        BCM2Client,
        BCM2CrcError,
        BCM2Error,
        BCM2ProtocolError,
        BCM2TimeoutError,
        TcpTransport,
        UdpTransport,
    )

DEFAULT_IP = "10.128.19.233"
DEFAULT_PORT = 501
DEFAULT_PLC_ID = 1

# Lista usada quando o script é executado sem parâmetros (--addr).
# Formato: (tipo, endereco, quantidade)
# Tipos aceitos: "word", "words", "bytes", "char", "port", "eeprom", "isi"
LEITURAS_PADRAO: List[Tuple[str, int, int]] = [
    ("words", 0x9528, 4),
]


def parse_addr(value: str) -> int:
    """Aceita endereço decimal (ex.: 33286) ou hexadecimal (ex.: 0x8206)."""
    return int(value, 0)


def parse_values(raw_values: Optional[List[str]]) -> List[int]:
    """Converte uma lista de strings (aceita itens separados por espaço ou vírgula, decimal/hex)."""
    if not raw_values:
        return []
    parsed: List[int] = []
    for token in raw_values:
        for part in token.split(","):
            part = part.strip()
            if part:
                parsed.append(int(part, 0))
    return parsed


def ler_registro(
    plc: BCM2Client,
    plc_id: int,
    tipo: str,
    addr: int,
    count: int,
) -> Dict[str, Any]:
    """Executa uma leitura e devolve um dicionário estruturado padrão."""
    if tipo == "word":
        val = plc.read_word(plc_id, addr)
        return {
            "type": "word",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": 1,
            "values": [val],
            "items": [
                {"address": addr, "address_hex": f"0x{addr:04X}", "value": val, "hex": f"0x{val:04X}"}
            ],
        }
    if tipo == "words":
        vals = plc.read_ram_words(plc_id, addr, count)
        items = []
        for i, val in enumerate(vals):
            cur = addr + i * 2
            items.append(
                {"address": cur, "address_hex": f"0x{cur:04X}", "value": val, "hex": f"0x{val:04X}"}
            )
        return {
            "type": "words",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": len(vals),
            "values": vals,
            "items": items,
        }
    if tipo in ("bytes", "eeprom", "isi"):
        readers = {
            "bytes": plc.read_ram_bytes,
            "eeprom": plc.read_eeprom_bytes,
            "isi": plc.read_isi_bytes,
        }
        raw = readers[tipo](plc_id, addr, count)
        vals = list(raw)
        return {
            "type": tipo,
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": len(vals),
            "values": vals,
            "hex": raw.hex(" "),
        }
    if tipo == "char":
        val = plc.read_char(plc_id, addr)
        return {
            "type": "char",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": 1,
            "values": [val],
            "items": [
                {"address": addr, "address_hex": f"0x{addr:04X}", "value": val, "hex": f"0x{val:02X}"}
            ],
        }
    if tipo == "port":
        val = plc.read_port(plc_id, addr)
        return {
            "type": "port",
            "address": addr,
            "address_hex": f"0x{addr:02X}",
            "count": 1,
            "values": [val],
            "binary": f"0b{val:08b}",
        }
    raise ValueError(f"Tipo de leitura inválido: {tipo}")


def imprimir_resultado_texto(res: Dict[str, Any]) -> None:
    """Formata um resultado de leitura para saída legível no terminal."""
    tipo = res["type"]
    if tipo in ("word", "words"):
        for item in res["items"]:
            print(
                f"[Word]   {item['address_hex']} ({item['address']}) = {item['value']} ({item['hex']})"
            )
    elif tipo in ("bytes", "eeprom", "isi"):
        label = {"bytes": "RAM", "eeprom": "EEPROM", "isi": "ISI"}[tipo]
        print(
            f"[{label:<6}] {res['address_hex']} ({res['address']}, {res['count']} B) = {res['hex']}"
        )
    elif tipo == "char":
        item = res["items"][0]
        print(
            f"[Char]   {item['address_hex']} ({item['address']}) = {item['value']} ({item['hex']})"
        )
    elif tipo == "port":
        print(
            f"[Port]   {res['address']} = {res['values'][0]} ({res['binary']})"
        )
    elif tipo == "clock":
        print("[Clock]  Relógio do CLP sincronizado com a hora local.")


def escrever_registro(
    plc: BCM2Client,
    plc_id: int,
    tipo: str,
    addr: Optional[int],
    values: List[int],
) -> Dict[str, Any]:
    """Executa uma escrita no CLP e devolve um dicionário estruturado padrão."""
    if tipo == "clock":
        plc.sync_clock(plc_id)
        return {
            "action": "write",
            "type": "clock",
            "written": True,
        }

    if addr is None:
        raise ValueError("Informe --addr para escrever em memória/porta.")
    if not values:
        raise ValueError("Informe ao menos um valor em --values para escrever.")

    if tipo == "word":
        if len(values) != 1:
            raise ValueError("Para --type word informe exatamente 1 valor (ou use --type words).")
        val = values[0] & 0xFFFF
        plc.write_word(plc_id, addr, val)
        return {
            "action": "write",
            "type": "word",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": 1,
            "values": [val],
            "items": [
                {"address": addr, "address_hex": f"0x{addr:04X}", "value": val, "hex": f"0x{val:04X}"}
            ],
            "written": True,
        }
    if tipo == "words":
        norm = [v & 0xFFFF for v in values]
        plc.write_ram_words(plc_id, addr, norm)
        items = [
            {
                "address": addr + i * 2,
                "address_hex": f"0x{addr + i * 2:04X}",
                "value": v,
                "hex": f"0x{v:04X}",
            }
            for i, v in enumerate(norm)
        ]
        return {
            "action": "write",
            "type": "words",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": len(norm),
            "values": norm,
            "items": items,
            "written": True,
        }
    if tipo in ("bytes", "isi"):
        for v in values:
            if not (0 <= v <= 255):
                raise ValueError(f"Valor fora de 0..255 para byte: {v}")
        raw = bytes(values)
        if tipo == "bytes":
            plc.write_ram_bytes(plc_id, addr, raw)
        else:
            plc.write_isi_bytes(plc_id, addr, raw)
        return {
            "action": "write",
            "type": tipo,
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": len(values),
            "values": list(raw),
            "hex": raw.hex(" "),
            "written": True,
        }
    if tipo == "char":
        if len(values) != 1:
            raise ValueError("Para --type char informe exatamente 1 valor.")
        val = values[0]
        if not (0 <= val <= 255):
            raise ValueError(f"Valor fora de 0..255 para char: {val}")
        plc.write_char(plc_id, addr, val)
        return {
            "action": "write",
            "type": "char",
            "address": addr,
            "address_hex": f"0x{addr:04X}",
            "count": 1,
            "values": [val],
            "items": [
                {"address": addr, "address_hex": f"0x{addr:04X}", "value": val, "hex": f"0x{val:02X}"}
            ],
            "written": True,
        }
    if tipo == "port":
        if len(values) != 1:
            raise ValueError("Para --type port informe exatamente 1 valor.")
        val = values[0]
        if not (0 <= val <= 255):
            raise ValueError(f"Valor fora de 0..255 para port: {val}")
        plc.write_port(plc_id, addr, val)
        return {
            "action": "write",
            "type": "port",
            "address": addr,
            "address_hex": f"0x{addr:02X}",
            "count": 1,
            "values": [val],
            "binary": f"0b{val:08b}",
            "written": True,
        }
    if tipo == "eeprom":
        raise ValueError("EEPROM é somente leitura no protocolo BCM2.")
    raise ValueError(f"Tipo de escrita inválido: {tipo}")


def imprimir_escrita_texto(res: Dict[str, Any]) -> None:
    """Formata o resultado de escrita para saída legível no terminal."""
    tipo = res["type"]
    if tipo == "clock":
        print("[Write]  Relógio do CLP sincronizado com sucesso.")
        return
    if tipo in ("word", "words"):
        for item in res["items"]:
            print(
                f"[Write]  Word {item['address_hex']} ({item['address']}) <- {item['value']} ({item['hex']}) OK"
            )
    elif tipo in ("bytes", "isi"):
        label = "RAM" if tipo == "bytes" else "ISI"
        print(
            f"[Write]  {label} {res['address_hex']} ({res['address']}, {res['count']} B) <- {res['hex']} OK"
        )
    elif tipo == "char":
        item = res["items"][0]
        print(
            f"[Write]  Char {item['address_hex']} ({item['address']}) <- {item['value']} ({item['hex']}) OK"
        )
    elif tipo == "port":
        print(
            f"[Write]  Port {res['address']} <- {res['values'][0]} ({res['binary']}) OK"
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Leitura de memórias de CLP BCM via protocolo BCM2."
    )
    parser.add_argument("--ip", default=DEFAULT_IP, help=f"IP do CLP (padrão: {DEFAULT_IP})")
    parser.add_argument(
        "--port", type=int, default=DEFAULT_PORT, help=f"Porta IP (padrão: {DEFAULT_PORT})"
    )
    parser.add_argument(
        "--id", type=int, default=DEFAULT_PLC_ID, help=f"ID do CLP 1..126 (padrão: {DEFAULT_PLC_ID})"
    )
    parser.add_argument(
        "--udp", action="store_true", help="Usar UDP/IP em vez de TCP/IP"
    )
    parser.add_argument(
        "--type",
        choices=("word", "words", "bytes", "char", "port", "eeprom", "isi", "clock"),
        default="word",
        help="Tipo de memória (padrão: word; 'clock' apenas com --write)",
    )
    parser.add_argument(
        "--addr",
        type=parse_addr,
        default=None,
        help="Endereço inicial em decimal ou hex (ex.: 0x9528 ou 38184)",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=1,
        help="Quantidade de elementos na leitura para words/bytes/eeprom/isi (padrão: 1)",
    )
    parser.add_argument(
        "--write",
        action="store_true",
        help="Ativa modo escrita (use junto com --addr e --values)",
    )
    parser.add_argument(
        "--values",
        nargs="+",
        default=None,
        help="Valor(es) a escrever no modo --write (ex.: --values 123 ou --values 10 20 30)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=2.0,
        help="Timeout de comunicação em segundos (padrão: 2.0)",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=2,
        help="Número de retentativas em timeout (padrão: 2)",
    )
    parser.add_argument(
        "--strict-char-len",
        action="store_true",
        help="Usa LEN=4 na função 0x02 (read_char) caso o CLP rejeite LEN=3 da DLL",
    )
    parser.add_argument(
        "--loop",
        type=float,
        default=0.0,
        help="Intervalo em segundos para leitura contínua (0 = lê uma vez e encerra)",
    )
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Mostra os quadros TX/RX em hexadecimal (stderr)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Retorna resposta estruturada em JSON padrão no stdout",
    )
    return parser


def _build_json_envelope(
    args: argparse.Namespace,
    *,
    ok: bool,
    results: List[Dict[str, Any]],
    error: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    return {
        "ok": ok,
        "ip": args.ip,
        "port": args.port,
        "protocol": "udp" if args.udp else "tcp",
        "plc_id": args.id,
        "timestamp": datetime.datetime.now().astimezone().isoformat(),
        "results": results,
        "error": error,
    }


def _classify_bcm2_error(exc: BCM2Error) -> str:
    if isinstance(exc, BCM2TimeoutError):
        return "BCM2_TIMEOUT"
    if isinstance(exc, BCM2CrcError):
        return "BCM2_CRC_ERROR"
    if isinstance(exc, BCM2ProtocolError):
        return "BCM2_PROTOCOL_ERROR"
    return "BCM2_ERROR"


def main() -> int:
    args = build_parser().parse_args()
    transport = (
        UdpTransport(args.ip, args.port, timeout=args.timeout)
        if args.udp
        else TcpTransport(args.ip, args.port, timeout=args.timeout)
    )
    proto = "UDP" if args.udp else "TCP"
    leituras = (
        [(args.type, args.addr, args.count)]
        if args.addr is not None
        else LEITURAS_PADRAO
    )

    if not args.json:
        print(f"Conectando em {args.ip}:{args.port} ({proto}), CLP ID={args.id}...")

    try:
        valores_escrita = parse_values(args.values) if args.write else []
        if not args.write and args.type == "clock":
            raise ValueError("--type clock só pode ser usado com --write.")

        with BCM2Client(
            transport,
            retries=args.retries,
            strict_char_read_length=args.strict_char_len,
            debug=args.debug,
        ) as plc:
            if args.write:
                res_escrita = escrever_registro(
                    plc, args.id, args.type, args.addr, valores_escrita
                )
                if args.json:
                    envelope = _build_json_envelope(args, ok=True, results=[res_escrita])
                    print(json.dumps(envelope, ensure_ascii=False), flush=True)
                else:
                    imprimir_escrita_texto(res_escrita)
            else:
                while True:
                    resultados = [
                        ler_registro(plc, args.id, tipo, addr, count)
                        for tipo, addr, count in leituras
                    ]
                    if args.json:
                        envelope = _build_json_envelope(args, ok=True, results=resultados)
                        print(json.dumps(envelope, ensure_ascii=False), flush=True)
                    else:
                        for res in resultados:
                            imprimir_resultado_texto(res)
                    if args.loop <= 0:
                        break
                    if not args.json:
                        print("-" * 40)
                    time.sleep(args.loop)
    except KeyboardInterrupt:
        if not args.json:
            print("\nInterrompido pelo usuário.")
        return 0
    except BCM2Error as exc:
        if args.json:
            err = {"code": _classify_bcm2_error(exc), "message": str(exc)}
            if isinstance(exc, BCM2ProtocolError) and exc.status_code is not None:
                err["status_code"] = exc.status_code
            envelope = _build_json_envelope(args, ok=False, results=[], error=err)
            print(json.dumps(envelope, ensure_ascii=False), flush=True)
        else:
            print(f"Erro BCM2: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        if args.json:
            err = {"code": "SOCKET_ERROR", "message": str(exc), "winerror": getattr(exc, "winerror", None)}
            envelope = _build_json_envelope(args, ok=False, results=[], error=err)
            print(json.dumps(envelope, ensure_ascii=False), flush=True)
        else:
            print(f"Erro de rede/socket: {exc}", file=sys.stderr)
        return 2
    except ValueError as exc:
        if args.json:
            err = {"code": "INVALID_ARGUMENT", "message": str(exc)}
            envelope = _build_json_envelope(args, ok=False, results=[], error=err)
            print(json.dumps(envelope, ensure_ascii=False), flush=True)
        else:
            print(f"Parâmetro inválido: {exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
