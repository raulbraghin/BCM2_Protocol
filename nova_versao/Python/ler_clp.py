"""
CLI de leitura/escrita para CLP BCM (protocolo BCM2 Mestre-Escravo).

Correções em relação à versão original:
  - Import corrigido: funciona com `python ler_clp.py` e com `python -m`.
  - Endereços e valores validados (sem truncamento silencioso em 16 bits).
  - Tabela de tags opcional (--tags/--tag) com controle de acesso e faixa.
  - Verificação pós-escrita (leitura de conferência).
  - --dry-run para simular sem escrever.
  - --redact para não expor IP/porta em logs e respostas.
  - Timestamp sempre UTC (ISO-8601 com "Z") e schema_version.
  - Exit code 4 para escrita negada pela política local.
  - Reconexão automática no modo --loop.

Exemplos:
    python ler_clp.py
    python ler_clp.py --addr 0x9528 --type words --count 4 --json
    python ler_clp.py --write --addr 0x9528 --type word --values 123 --json
    python ler_clp.py --tags tags.json --tag bomba1_setpoint --write --values 50 --json
    python ler_clp.py --ip 10.128.19.231 --port 501 --id 1 --type words --addr 0x9528 --count 4 --json --redact
"""

from __future__ import annotations

import argparse
import datetime
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Garante UTF-8 no stdout/stderr mesmo em consoles Windows (cp850/cp1252).
# Sem isso, o JSON com acentos chegava corrompido ao Node-RED/consumidores.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # pragma: no cover
        pass

try:  # execução direta: python ler_clp.py
    from bcm2_plc import (
        BCM2Client,
        BCM2CrcError,
        BCM2Error,
        BCM2ProtocolError,
        BCM2ResponseMismatchError,
        BCM2TimeoutError,
        BCM2WriteDeniedError,
        MAX_BLOCK_BYTES,
        MAX_BLOCK_WORDS,
        TcpTransport,
        UdpTransport,
    )
except ImportError:  # execução como pacote: python -m Python.ler_clp
    from .bcm2_plc import (  # type: ignore[no-redef]
        BCM2Client,
        BCM2CrcError,
        BCM2Error,
        BCM2ProtocolError,
        BCM2ResponseMismatchError,
        BCM2TimeoutError,
        BCM2WriteDeniedError,
        MAX_BLOCK_BYTES,
        MAX_BLOCK_WORDS,
        TcpTransport,
        UdpTransport,
    )


SCHEMA_VERSION = 1
DEFAULT_IP = "10.128.19.233"
DEFAULT_PORT = 501
DEFAULT_PLC_ID = 1

EXIT_OK = 0
EXIT_BCM2 = 1
EXIT_SOCKET = 2
EXIT_ARGUMENT = 3
EXIT_WRITE_DENIED = 4

# Lista usada quando o script é executado sem parâmetros (--addr/--tag).
# Formato: (tipo, endereco, quantidade)
LEITURAS_PADRAO: List[Tuple[str, int, int]] = [
    ("words", 0x9528, 4),
]

TYPE_INFO: Dict[str, Dict[str, int]] = {
    "port": {"max_addr": 0xFF, "max_count": 1, "value_max": 0xFF, "step": 1},
    "char": {"max_addr": 0xFFFF, "max_count": 1, "value_max": 0xFF, "step": 1},
    "word": {"max_addr": 0xFFFF, "max_count": 1, "value_max": 0xFFFF, "step": 2},
    "words": {
        "max_addr": 0xFFFF,
        "max_count": MAX_BLOCK_WORDS,
        "value_max": 0xFFFF,
        "step": 2,
    },
    "bytes": {
        "max_addr": 0xFFFF,
        "max_count": MAX_BLOCK_BYTES,
        "value_max": 0xFF,
        "step": 1,
    },
    "isi": {
        "max_addr": 0xFFFF,
        "max_count": MAX_BLOCK_BYTES,
        "value_max": 0xFF,
        "step": 1,
    },
    "eeprom": {
        "max_addr": 0xFFFF,
        "max_count": MAX_BLOCK_BYTES,
        "value_max": 0xFF,
        "step": 1,
    },
    "clock": {"max_addr": 0, "max_count": 1, "value_max": 0, "step": 0},
}

# Tipos em que a escrita é permitida pelo protocolo.
TIPOS_SOMENTE_LEITURA = {"eeprom"}


def parse_addr(value: str) -> int:
    """Aceita endereço decimal (ex.: 38184) ou hexadecimal (ex.: 0x9528), 0..65535."""
    text = str(value).strip()
    if not text or text.startswith("-"):
        raise ValueError(f"Endereço inválido: {value}")
    try:
        # int(text, 0) rejeita "010" (octal) e aceita 0x...
        if text.lower().startswith("0x"):
            number = int(text, 16)
        else:
            if not text.isdigit():
                raise ValueError
            number = int(text, 10)
    except ValueError as exc:
        raise ValueError(f"Endereço inválido: {value}") from exc
    if not 0 <= number <= 0xFFFF:
        raise ValueError(f"Endereço inválido: {value} (esperado 0..65535)")
    return number


def parse_int(value: str, label: str, minimum: int, maximum: int) -> int:
    try:
        number = int(str(value), 10)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} deve ser inteiro: {value}") from exc
    if not minimum <= number <= maximum:
        raise ValueError(f"{label} deve ser {minimum}..{maximum} (recebido {number})")
    return number


def parse_values(raw_values: Optional[List[str]]) -> List[int]:
    """Converte valores (espaço/vírgula, decimal/hex) em inteiros, preservando o sinal."""
    if not raw_values:
        return []
    parsed: List[int] = []
    for token in raw_values:
        for part in token.split(","):
            part = part.strip()
            if not part:
                continue
            negative = part.startswith("-")
            body = part[1:] if negative else part
            try:
                if body.lower().startswith("0x"):
                    value = int(body, 16)
                elif body.isdigit():
                    value = int(body, 10)
                else:
                    raise ValueError
            except ValueError as exc:
                raise ValueError(f"Valor inválido: {part}") from exc
            parsed.append(-value if negative else value)
    return parsed


def validate_range(tipo: str, addr: Optional[int], count: int) -> None:
    info = TYPE_INFO.get(tipo)
    if info is None:
        raise ValueError(f"Tipo inválido: {tipo}")
    if tipo == "clock" or addr is None:
        return
    if not 0 <= addr <= info["max_addr"]:
        raise ValueError(
            f"Endereço {addr} fora da faixa para {tipo} (0..{info['max_addr']})"
        )
    if not 1 <= count <= info["max_count"]:
        raise ValueError(
            f"--count deve ser 1..{info['max_count']} para {tipo} (recebido {count})"
        )
    last = addr + (count - 1) * info["step"]
    if last > 0xFFFF:
        raise ValueError(
            f"A leitura termina em 0x{last:04X}, acima de 0xFFFF"
        )


def validate_values(tipo: str, values: Sequence[int]) -> None:
    info = TYPE_INFO.get(tipo)
    if info is None:
        raise ValueError(f"Tipo inválido: {tipo}")
    if tipo in TIPOS_SOMENTE_LEITURA:
        raise ValueError("EEPROM é somente leitura no protocolo BCM2.")
    if tipo == "clock":
        if values:
            raise ValueError("--type clock não aceita --values")
        return
    if not values:
        raise ValueError("Informe ao menos um valor em --values.")
    if tipo in ("word", "char", "port") and len(values) != 1:
        raise ValueError(f"Para --type {tipo} informe exatamente 1 valor.")
    if len(values) > info["max_count"]:
        raise ValueError(
            f"Para --type {tipo} informe no máximo {info['max_count']} valores."
        )
    for index, value in enumerate(values):
        if not 0 <= value <= info["value_max"]:
            raise ValueError(
                f"Valor[{index}] = {value} fora de 0..{info['value_max']} para {tipo}. "
                "A versão original truncava o valor silenciosamente."
            )


def load_tag_table(file_path: str) -> Dict[str, Dict[str, Any]]:
    try:
        with open(Path(file_path).resolve(), "r", encoding="utf-8") as handle:
            parsed = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Não foi possível ler a tabela de tags: {exc}") from exc
    tags = parsed.get("tags") if isinstance(parsed, dict) else None
    if not isinstance(tags, dict):
        tags = parsed if isinstance(parsed, dict) else None
    if not isinstance(tags, dict):
        raise ValueError("Tabela de tags inválida: esperado objeto")
    return tags


def apply_tag(args: argparse.Namespace, tags: Dict[str, Dict[str, Any]]) -> None:
    if not args.tag:
        return
    tag = tags.get(args.tag)
    if not isinstance(tag, dict):
        raise ValueError(f"Tag não encontrada: {args.tag}")
    tipo = tag.get("type")
    if tipo not in TYPE_INFO or tipo == "clock":
        raise ValueError(f"Tag {args.tag}: tipo inválido ({tipo})")
    args.type = tipo
    args.addr = parse_addr(str(tag.get("address")))
    args.count = int(tag.get("count", 1))
    if "plc_id" in tag:
        args.id = parse_int(str(tag["plc_id"]), "plc_id da tag", 1, 126)
    validate_range(args.type, args.addr, args.count)
    args.tag_access = str(tag.get("access", "r")).lower()
    args.tag_min = int(tag["min"]) if "min" in tag else None
    args.tag_max = int(tag["max"]) if "max" in tag else None


def enforce_tag_policy(args: argparse.Namespace, values: Sequence[int]) -> None:
    if not args.tag or not args.write:
        return
    if args.tag_access not in ("rw", "wr", "w"):
        raise BCM2WriteDeniedError(
            f"Tag {args.tag} é somente leitura (access={args.tag_access})"
        )
    for index, value in enumerate(values):
        if args.tag_min is not None and value < args.tag_min:
            raise BCM2WriteDeniedError(
                f"Valor[{index}]={value} abaixo do mínimo da tag {args.tag} ({args.tag_min})"
            )
        if args.tag_max is not None and value > args.tag_max:
            raise BCM2WriteDeniedError(
                f"Valor[{index}]={value} acima do máximo da tag {args.tag} ({args.tag_max})"
            )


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


def escrever_registro(
    plc: Optional[BCM2Client],
    plc_id: int,
    tipo: str,
    addr: Optional[int],
    values: List[int],
    *,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Executa uma escrita no CLP e devolve um dicionário estruturado padrão."""
    if tipo == "clock":
        if not dry_run and plc is not None:
            plc.sync_clock(plc_id)
        return {
            "action": "write",
            "type": "clock",
            "written": not dry_run,
            "dry_run": dry_run,
        }

    if addr is None:
        raise ValueError("Informe --addr para escrever em memória/porta.")
    validate_values(tipo, values)

    if tipo == "word":
        val = values[0]
        if not dry_run and plc is not None:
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
            "written": not dry_run,
            "dry_run": dry_run,
        }
    if tipo == "words":
        norm = list(values)
        if not dry_run and plc is not None:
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
            "written": not dry_run,
            "dry_run": dry_run,
        }
    if tipo in ("bytes", "isi"):
        raw = bytes(values)
        if not dry_run and plc is not None:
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
            "values": list(values),
            "hex": raw.hex(" "),
            "written": not dry_run,
            "dry_run": dry_run,
        }
    if tipo == "char":
        val = values[0]
        if not dry_run and plc is not None:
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
            "written": not dry_run,
            "dry_run": dry_run,
        }
    if tipo == "port":
        val = values[0]
        if not dry_run and plc is not None:
            plc.write_port(plc_id, addr, val)
        return {
            "action": "write",
            "type": "port",
            "address": addr,
            "address_hex": f"0x{addr:02X}",
            "count": 1,
            "values": [val],
            "binary": f"0b{val:08b}",
            "written": not dry_run,
            "dry_run": dry_run,
        }
    raise ValueError(f"Tipo de escrita inválido: {tipo}")


def verificar_escrita(
    plc: BCM2Client, plc_id: int, res: Dict[str, Any]
) -> Dict[str, Any]:
    """Relê o que foi escrito e compara com o esperado."""
    if res["type"] == "clock":
        return {"checked": False, "ok": None, "reason": "clock não é verificável por leitura"}
    atual = ler_registro(plc, plc_id, res["type"], res["address"], res["count"])
    esperado_vals = res["values"]
    atuais = atual["values"]
    ok = len(esperado_vals) == len(atuais) and all(
        a == b for a, b in zip(esperado_vals, atuais)
    )
    return {"checked": True, "ok": ok, "expected": esperado_vals, "actual": atuais}


def imprimir_escrita_texto(res: Dict[str, Any]) -> None:
    """Formata o resultado de escrita para saída legível no terminal."""
    prefixo = "DryRun" if res.get("dry_run") else "Write"
    tipo = res["type"]
    if tipo == "clock":
        print(
            "[DryRun] Sincronização de relógio NÃO enviada."
            if res.get("dry_run")
            else "[Write]  Relógio do CLP sincronizado com sucesso."
        )
        return
    if tipo in ("word", "words"):
        for item in res["items"]:
            print(
                f"[{prefixo}]  Word {item['address_hex']} ({item['address']}) <- {item['value']} ({item['hex']})"
                + ("" if res.get("dry_run") else " OK")
            )
    elif tipo in ("bytes", "isi"):
        label = "RAM" if tipo == "bytes" else "ISI"
        print(
            f"[{prefixo}]  {label} {res['address_hex']} ({res['address']}, {res['count']} B) <- {res['hex']}"
            + ("" if res.get("dry_run") else " OK")
        )
    elif tipo == "char":
        item = res["items"][0]
        print(
            f"[{prefixo}]  Char {item['address_hex']} ({item['address']}) <- {item['value']} ({item['hex']})"
            + ("" if res.get("dry_run") else " OK")
        )
    elif tipo == "port":
        print(
            f"[{prefixo}]  Port {res['address_hex']} <- {res['values'][0]} ({res['binary']})"
            + ("" if res.get("dry_run") else " OK")
        )


class _ArgumentParser(argparse.ArgumentParser):
    """Mantém o exit code 3 (argumento inválido) documentado pelo contrato."""

    def error(self, message: str) -> None:  # type: ignore[override]
        raise ValueError(message)


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(
        description="Leitura/escrita em CLPs BCM via protocolo BCM2.",
        epilog="Em planta com vários CLPs, informe --ip, --port e --id de cada equipamento.",
    )
    parser.add_argument("--ip", default=DEFAULT_IP, help=f"IP do CLP (padrão: {DEFAULT_IP})")
    parser.add_argument(
        "--port", type=int, default=DEFAULT_PORT, help=f"Porta IP (padrão: {DEFAULT_PORT})"
    )
    parser.add_argument(
        "--id", type=int, default=DEFAULT_PLC_ID, help=f"ID do CLP 1..126 (padrão: {DEFAULT_PLC_ID})"
    )
    parser.add_argument("--udp", action="store_true", help="Usar UDP/IP em vez de TCP/IP")
    parser.add_argument(
        "--type",
        choices=tuple(TYPE_INFO),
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
        help="Quantidade de elementos (words: 1..124; bytes/eeprom/isi: 1..248)",
    )
    parser.add_argument(
        "--write", action="store_true", help="Ativa modo escrita (use com --addr e --values)"
    )
    parser.add_argument(
        "--values",
        nargs="+",
        default=None,
        help="Valor(es) a escrever no modo --write (ex.: --values 123)",
    )
    parser.add_argument(
        "--verify",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Confere a escrita lendo de volta (padrão: verifica)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        dest="dry_run",
        help="Monta a operação sem enviar nada ao CLP",
    )
    parser.add_argument(
        "--tags", default=None, help="Tabela de tags JSON (nome -> tipo/endereço/faixa)"
    )
    parser.add_argument(
        "--tag", default=None, help="Usa uma tag da tabela (substitui --type/--addr)"
    )
    parser.add_argument(
        "--redact",
        action="store_true",
        help="Oculta IP/porta nas respostas e mensagens de erro",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=2.0,
        help="Timeout de comunicação em segundos (padrão: 2.0; máx: 60)",
    )
    parser.add_argument(
        "--retries", type=int, default=2, help="Retentativas em timeout/CRC (padrão: 2; máx: 10)"
    )
    parser.add_argument(
        "--strict-char-len",
        action="store_true",
        dest="strict_char_len",
        help="Usa LEN=4 na função 0x02 (read_char)",
    )
    parser.add_argument(
        "--loop",
        type=float,
        default=0.0,
        help="Intervalo para leitura contínua (0 = lê uma vez; reconecta em falha)",
    )
    parser.add_argument(
        "--debug", action="store_true", help="Mostra os quadros TX/RX em hexadecimal (stderr)"
    )
    parser.add_argument(
        "--json", action="store_true", help="Retorna resposta estruturada em JSON no stdout"
    )
    return parser


def _utc_now() -> str:
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _build_json_envelope(
    args: argparse.Namespace,
    *,
    ok: bool,
    results: List[Dict[str, Any]],
    error: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "ok": ok,
        "timestamp": _utc_now(),
        "protocol": "udp" if args.udp else "tcp",
        "plc_id": args.id,
        "ip": None if args.redact else args.ip,
        "port": None if args.redact else args.port,
        "tag": getattr(args, "tag", None),
        "results": results,
        "error": error,
    }


def _redact_message(args: argparse.Namespace, message: str) -> str:
    text = str(message)
    if args.redact and getattr(args, "ip", None):
        text = text.replace(args.ip, "***")
    return text


def _classify_bcm2_error(exc: BaseException) -> str:
    if isinstance(exc, BCM2WriteDeniedError):
        return "WRITE_DENIED"
    if isinstance(exc, BCM2TimeoutError):
        return "BCM2_TIMEOUT"
    if isinstance(exc, BCM2CrcError):
        return "BCM2_CRC_ERROR"
    if isinstance(exc, BCM2ResponseMismatchError):
        return "BCM2_RESPONSE_MISMATCH"
    if isinstance(exc, BCM2ProtocolError):
        return "BCM2_PROTOCOL_ERROR"
    return "BCM2_ERROR"


def _emit_error(args: argparse.Namespace, exc: BaseException, exit_code: int) -> None:
    if args.json:
        err: Dict[str, Any] = {
            "code": _classify_bcm2_error(exc),
            "message": _redact_message(args, str(exc)),
        }
        if isinstance(exc, BCM2ProtocolError) and exc.status_code is not None:
            err["status_code"] = exc.status_code
        if isinstance(exc, OSError):
            err["winerror"] = getattr(exc, "winerror", None)
        envelope = _build_json_envelope(args, ok=False, results=[], error=err)
        print(json.dumps(envelope, ensure_ascii=False), flush=True)
    elif isinstance(exc, BCM2WriteDeniedError):
        print(f"Escrita negada: {_redact_message(args, str(exc))}", file=sys.stderr)
    elif isinstance(exc, BCM2Error):
        print(f"Erro BCM2: {_redact_message(args, str(exc))}", file=sys.stderr)
    elif isinstance(exc, ValueError):
        print(f"Parâmetro inválido: {exc}", file=sys.stderr)
    else:
        print(f"Erro de rede/socket: {_redact_message(args, str(exc))}", file=sys.stderr)


def main(argv: Optional[Sequence[str]] = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    type_provided = "--type" in argv
    try:
        args = build_parser().parse_args(argv)
    except ValueError as exc:
        print(f"Parâmetro inválido: {exc}", file=sys.stderr)
        return EXIT_ARGUMENT

    # Validações que o argparse não cobre.
    try:
        if not 1 <= args.port <= 65535:
            raise ValueError("--port deve ser 1..65535")
        if not 1 <= args.id <= 126:
            raise ValueError("--id deve ser 1..126")
        if not 0.1 <= args.timeout <= 60:
            raise ValueError("--timeout deve ser 0.1..60 segundos")
        if not 0 <= args.retries <= 10:
            raise ValueError("--retries deve ser 0..10")
        if args.loop < 0:
            raise ValueError("--loop deve ser zero ou maior")
        if args.dry_run and not args.write:
            raise ValueError("--dry-run só faz sentido com --write.")
        if args.tag and not args.tags:
            raise ValueError("--tag exige --tags <arquivo.json>")
        if args.tag and args.addr is not None:
            raise ValueError("Com --tag não informe --addr (vem da tabela de tags)")
        if args.tag and type_provided:
            raise ValueError("Com --tag não informe --type (vem da tabela de tags)")
        if args.tag and "--count" in argv:
            raise ValueError("Com --tag não informe --count (vem da tabela de tags)")
        if not args.tag:
            validate_range(args.type, args.addr, args.count)
        args.tag_access = "r"
        args.tag_min = None
        args.tag_max = None
        if args.tags:
            tags = load_tag_table(args.tags)
            apply_tag(args, tags)
    except (ValueError, OSError) as exc:
        _emit_error(args, exc, EXIT_ARGUMENT)
        return EXIT_ARGUMENT

    transporte = (
        UdpTransport(args.ip, args.port, timeout=args.timeout)
        if args.udp
        else TcpTransport(args.ip, args.port, timeout=args.timeout)
    )
    cliente = BCM2Client(
        transporte,
        retries=args.retries,
        strict_char_read_length=args.strict_char_len,
        debug=args.debug,
        writes_allowed=args.write and not args.dry_run,
    )

    proto = "UDP" if args.udp else "TCP"
    if not args.json and not args.dry_run:
        print(f"Conectando em {args.ip}:{args.port} ({proto}), CLP ID={args.id}...")

    conectado = False
    try:
        if not args.write and args.type == "clock":
            raise ValueError("--type clock só pode ser usado com --write.")

        valores = parse_values(args.values) if args.write else []
        if args.write:
            validate_values(args.type, valores)
            enforce_tag_policy(args, valores)

        if args.dry_run:
            res = escrever_registro(
                None, args.id, args.type, args.addr, valores, dry_run=True
            )
            if args.json:
                print(
                    json.dumps(
                        _build_json_envelope(args, ok=True, results=[res]),
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
            else:
                imprimir_escrita_texto(res)
                print("[DryRun] Nada foi enviado ao CLP.")
            return EXIT_OK

        if args.write:
            cliente.open()
            conectado = True
            res = escrever_registro(cliente, args.id, args.type, args.addr, valores)
            if args.verify:
                verificacao = verificar_escrita(cliente, args.id, res)
                if verificacao["checked"]:
                    res["verified"] = verificacao["ok"] is True
                if verificacao["checked"] and verificacao["ok"] is False:
                    if args.json:
                        envelope = _build_json_envelope(args, ok=False, results=[res], error={
                            "code": "VERIFY_MISMATCH",
                            "message": "Leitura de conferência divergiu do valor escrito",
                            "verification": verificacao,
                        })
                        print(json.dumps(envelope, ensure_ascii=False), flush=True)
                    else:
                        imprimir_escrita_texto(res)
                        print(
                            "[Verify] DIVERGÊNCIA: esperado "
                            f"{verificacao['expected']}, lido {verificacao['actual']}",
                            file=sys.stderr,
                        )
                    return EXIT_BCM2
            if args.json:
                print(
                    json.dumps(
                        _build_json_envelope(args, ok=True, results=[res]),
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
            else:
                imprimir_escrita_texto(res)
                if args.verify and res.get("verified") is True:
                    print("[Verify] Leitura de conferência OK.")
            return EXIT_OK

        leituras = (
            [(args.type, args.addr, args.count)]
            if args.addr is not None
            else LEITURAS_PADRAO
        )

        while True:
            try:
                if not conectado:
                    cliente.open()
                    conectado = True
                resultados = [
                    ler_registro(cliente, args.id, tipo, addr, count)
                    for tipo, addr, count in leituras
                ]
                if args.json:
                    print(
                        json.dumps(
                            _build_json_envelope(args, ok=True, results=resultados),
                            ensure_ascii=False,
                        ),
                        flush=True,
                    )
                else:
                    for res in resultados:
                        imprimir_resultado_texto(res)
                if args.loop <= 0:
                    break
                if not args.json:
                    print("-" * 40)
            except (BCM2Error, OSError) as exc:
                if args.loop <= 0:
                    raise
                _emit_error(args, exc, EXIT_BCM2)
                cliente.close()
                conectado = False
                if not args.json:
                    print(
                        f"[Loop] Falha; nova tentativa em {args.loop}s...",
                        file=sys.stderr,
                    )
            if args.loop > 0:
                time.sleep(args.loop)
        return EXIT_OK
    except KeyboardInterrupt:
        if not args.json:
            print("\nInterrompido pelo usuário.")
        return EXIT_OK
    except BCM2WriteDeniedError as exc:
        _emit_error(args, exc, EXIT_WRITE_DENIED)
        return EXIT_WRITE_DENIED
    except BCM2Error as exc:
        _emit_error(args, exc, EXIT_BCM2)
        return EXIT_BCM2
    except (ValueError, TypeError) as exc:
        _emit_error(args, exc, EXIT_ARGUMENT)
        return EXIT_ARGUMENT
    except OSError as exc:
        _emit_error(args, exc, EXIT_SOCKET)
        return EXIT_SOCKET
    finally:
        cliente.close()


if __name__ == "__main__":
    raise SystemExit(main())
