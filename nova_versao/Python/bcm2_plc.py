"""
Cliente de comunicação BCM2 Mestre-Escravo para CLPs da marca BCM.

Versão corrigida (ver ../../README.md para o changelog completo).

Formato do quadro no fio:
    [0x05, 0x64, LEN, FUNC, PLC_ADDR, ...DATA..., CRC_LSB, CRC_MSB]

Correções relevantes em relação à versão original:
  - Resposta correlacionada com a requisição (FUNC e PLC_ADDR).
  - Retentativa em timeout e em erro de CRC (ruído de linha).
  - Ressincronização tolerante (não aborta em um 0x05 espúrio).
  - Acesso serializado com RLock (seguro para uso concorrente).
  - Timeout de conexão TCP e UDP "conectado" (descarta outras origens).
  - Escrita desabilitada por padrão, com faixa de endereços opcional.
  - Validação estrita de endereços/tamanhos (sem truncamento silencioso).
"""

from __future__ import annotations

import datetime
import socket
import struct
import sys
import threading
from dataclasses import dataclass
from enum import IntEnum
from typing import Iterable, List, Optional, Protocol, Sequence, Tuple

try:
    import serial  # type: ignore
except ImportError:  # pragma: no cover
    serial = None


SOE_EPOCH = datetime.datetime(1998, 1, 1, 0, 0, 0, tzinfo=datetime.timezone.utc)

PLC_ADDR_MIN = 1
PLC_ADDR_MAX = 126
MAX_PAYLOAD_BYTES = 255
MAX_BLOCK_BYTES = 248
MAX_BLOCK_WORDS = 124
DEFAULT_MAX_SYNC_BYTES = 64
MAX_RX_BUFFER_BYTES = 64 * 1024


class BCM2Function(IntEnum):
    """Códigos de função do protocolo BCM2 Mestre-Escravo."""

    READ_PORT = 0x01
    READ_CHAR = 0x02
    READ_WORD = 0x03
    READ_RAM_BLOCK = 0x05
    READ_EEPROM_BLOCK = 0x06
    READ_ISI_BLOCK = 0x07

    WRITE_PORT = 0x11
    WRITE_CHAR = 0x12
    WRITE_WORD = 0x13
    WRITE_RAM_BLOCK = 0x15
    WRITE_EEPROM_BLOCK = 0x16
    WRITE_ISI_BLOCK = 0x17

    SYNC_CLOCK = 0x1C


class BCM2Error(Exception):
    """Erro base de comunicação BCM2."""


class BCM2TimeoutError(BCM2Error):
    """Timeout aguardando resposta ou sincronismo do CLP."""


class BCM2CrcError(BCM2Error):
    """CRC inválido recebido no quadro de resposta."""


class BCM2ProtocolError(BCM2Error):
    """Quadro inválido ou código de erro retornado pelo CLP."""

    def __init__(self, message: str, status_code: Optional[int] = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class BCM2ResponseMismatchError(BCM2ProtocolError):
    """Resposta recebida não corresponde à requisição (eco atrasado, outro PLC)."""


class BCM2WriteDeniedError(BCM2Error):
    """Escrita recusada pela política local (padrão: escrita desabilitada)."""


def _assert_int(value: int, label: str, minimum: int, maximum: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not (
        minimum <= value <= maximum
    ):
        raise ValueError(f"{label} inválido: {value} (esperado {minimum}..{maximum})")
    return value


def crc16_modbus(data: bytes) -> int:
    """Calcula o CRC-16/MODBUS (polinômio 0xA001 refletido, init 0xFFFF)."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            if crc & 0x0001:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc & 0xFFFF


def encode_frame(
    func: int,
    plc_addr: int,
    addr: int = 0,
    extra_data: bytes = b"",
    *,
    include_addr: bool = True,
    addr_size: int = 2,
    length_override: Optional[int] = None,
) -> bytes:
    """Monta um quadro BCM2 completo com cabeçalho 0x05 0x64 e CRC-16."""
    _assert_int(func, "Função", 0, 0xFF)
    _assert_int(plc_addr, "Endereço de CLP", PLC_ADDR_MIN, PLC_ADDR_MAX)
    if addr_size not in (1, 2):
        raise ValueError(f"addr_size inválido: {addr_size} (esperado 1 ou 2)")

    if not isinstance(extra_data, (bytes, bytearray)):
        raise TypeError("extra_data deve ser bytes")
    extra = bytes(extra_data)
    if len(extra) > MAX_BLOCK_BYTES:
        raise ValueError(
            f"Bloco de dados excede {MAX_BLOCK_BYTES} bytes (recebido {len(extra)})"
        )

    payload = bytearray([func & 0xFF, plc_addr & 0xFF])
    if include_addr:
        _assert_int(addr, "Endereço", 0, 0xFF if addr_size == 1 else 0xFFFF)
        if addr_size == 1:
            payload.append(addr)
        else:
            payload.extend(struct.pack("<H", addr))
    payload.extend(extra)

    if len(payload) > MAX_PAYLOAD_BYTES:
        raise ValueError(
            f"Payload de {len(payload)} bytes excede o máximo de {MAX_PAYLOAD_BYTES}"
        )

    length_byte = len(payload)
    if length_override is not None:
        _assert_int(length_override, "length_override", 0, 0xFF)
        length_byte = length_override

    crc = crc16_modbus(bytes(payload))
    return bytes([0x05, 0x64, length_byte]) + bytes(payload) + struct.pack("<H", crc)


def decode_frame(frame: bytes) -> Tuple[int, int, bytes]:
    """
    Valida e decodifica um quadro BCM2 completo.

    Retorna (func_code, plc_addr, data_bytes).
    """
    if len(frame) < 7:
        raise BCM2ProtocolError(f"Quadro muito curto ({len(frame)} bytes)")
    if frame[0] != 0x05 or frame[1] != 0x64:
        raise BCM2ProtocolError(f"Cabeçalho inválido: {frame[:2].hex(' ')}")

    expected_crc = struct.unpack_from("<H", frame, len(frame) - 2)[0]
    body = frame[3:-2]
    computed_crc = crc16_modbus(body)
    if expected_crc != computed_crc:
        raise BCM2CrcError(
            f"CRC inválido: recebido 0x{expected_crc:04X}, esperado 0x{computed_crc:04X}"
        )

    raw_func = body[0]
    plc_addr = body[1]
    if raw_func & 0x40:
        raise BCM2ProtocolError(
            f"CLP {plc_addr} retornou erro na função 0x{raw_func:02X}",
            status_code=raw_func,
        )
    # Nas respostas reais o CLP seta o bit 0x20 no código da função
    # (ex.: requisição 0x05 -> resposta 0x25). Retira o flag para comparar
    # com a função canônica; o eco sem o bit também continua aceito.
    func = raw_func & 0xDF
    return func, plc_addr, body[2:]


class Transport(Protocol):
    """Interface de camada física (Serial, TCP, UDP)."""

    def open(self) -> None: ...
    def close(self) -> None: ...
    def clear_input(self) -> None: ...
    def write(self, data: bytes) -> None: ...
    def read_exact(self, size: int) -> bytes: ...


def _validated_timeout(timeout: float) -> float:
    try:
        value = float(timeout)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"timeout inválido: {timeout}") from exc
    if value <= 0:
        raise ValueError(f"timeout inválido: {timeout} (deve ser > 0)")
    return value


class SerialTransport:
    """Transporte serial RS-232/RS-485 usando pyserial."""

    def __init__(
        self,
        port: str,
        baudrate: int = 9600,
        bytesize: int = 8,
        parity: str = "N",
        stopbits: float = 1,
        timeout: float = 1.0,
        suppress_echo: bool = False,
    ) -> None:
        if serial is None:
            raise RuntimeError(
                "pyserial não encontrado. Instale com: pip install pyserial"
            )
        if not isinstance(port, str) or not port.strip():
            raise ValueError(f"Porta serial inválida: {port}")
        _assert_int(baudrate, "baudrate", 300, 4000000)
        _assert_int(bytesize, "bytesize", 5, 8)
        if str(parity).upper() not in ("N", "E", "O", "M", "S"):
            raise ValueError(f"Paridade inválida: {parity}")
        if float(stopbits) not in (1.0, 1.5, 2.0):
            raise ValueError(f"stopbits inválido: {stopbits}")
        self.port = port
        self.baudrate = baudrate
        self.bytesize = bytesize
        self.parity = str(parity).upper()
        self.stopbits = float(stopbits)
        self.timeout = _validated_timeout(timeout)
        self.suppress_echo = bool(suppress_echo)
        self._ser = None

    def open(self) -> None:
        if self._ser is not None and self._ser.is_open:
            return
        self._ser = serial.Serial(
            port=self.port,
            baudrate=self.baudrate,
            bytesize=self.bytesize,
            parity=self.parity,
            stopbits=self.stopbits,
            timeout=self.timeout,
        )

    def close(self) -> None:
        if self._ser is not None:
            try:
                self._ser.close()
            finally:
                self._ser = None

    def clear_input(self) -> None:
        if self._ser is not None:
            self._ser.reset_input_buffer()

    def write(self, data: bytes) -> None:
        if self._ser is None or not self._ser.is_open:
            raise BCM2Error("Porta serial não está aberta")
        self._ser.write(data)
        self._ser.flush()
        if self.suppress_echo:
            echo = self.read_exact(len(data))
            if echo != data:
                raise BCM2ProtocolError("Eco serial divergente dos bytes enviados")

    def read_exact(self, size: int) -> bytes:
        if self._ser is None or not self._ser.is_open:
            raise BCM2Error("Porta serial não está aberta")
        buf = bytearray()
        while len(buf) < size:
            chunk = self._ser.read(size - len(buf))
            if not chunk:
                raise BCM2TimeoutError(
                    f"Timeout serial lendo {size} bytes (recebidos {len(buf)})"
                )
            buf.extend(chunk)
        return bytes(buf)


class TcpTransport:
    """Transporte Ethernet TCP/IP (cliente mestre conectando ao CLP/conversor)."""

    def __init__(self, host: str, port: int = 502, timeout: float = 1.0) -> None:
        if not isinstance(host, str) or not host.strip():
            raise ValueError(f"host inválido: {host}")
        _assert_int(port, "porta TCP", 1, 65535)
        self.host = host
        self.port = port
        self.timeout = _validated_timeout(timeout)
        self._sock: Optional[socket.socket] = None

    def open(self) -> None:
        if self._sock is not None:
            return
        sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        sock.settimeout(self.timeout)
        self._sock = sock

    def close(self) -> None:
        if self._sock is not None:
            try:
                self._sock.close()
            finally:
                self._sock = None

    def clear_input(self) -> None:
        if self._sock is None:
            return
        self._sock.setblocking(False)
        try:
            while self._sock.recv(1024):
                pass
        except (BlockingIOError, OSError):
            pass
        finally:
            self._sock.settimeout(self.timeout)

    def write(self, data: bytes) -> None:
        if self._sock is None:
            raise BCM2Error("Socket TCP não está conectado")
        self._sock.sendall(data)

    def read_exact(self, size: int) -> bytes:
        if self._sock is None:
            raise BCM2Error("Socket TCP não está conectado")
        buf = bytearray()
        while len(buf) < size:
            try:
                chunk = self._sock.recv(size - len(buf))
            except socket.timeout as exc:
                raise BCM2TimeoutError(
                    f"Timeout TCP lendo {size} bytes (recebidos {len(buf)})"
                ) from exc
            if not chunk:
                raise BCM2Error("Conexão TCP encerrada pelo equipamento remoto")
            buf.extend(chunk)
        return bytes(buf)


class UdpTransport:
    """Transporte Ethernet UDP/IP (socket "conectado" ao CLP)."""

    def __init__(self, host: str, port: int = 502, timeout: float = 1.0) -> None:
        if not isinstance(host, str) or not host.strip():
            raise ValueError(f"host inválido: {host}")
        _assert_int(port, "porta UDP", 1, 65535)
        self.host = host
        self.port = port
        self.timeout = _validated_timeout(timeout)
        self._sock: Optional[socket.socket] = None
        self._rx_buf = bytearray()

    def open(self) -> None:
        if self._sock is not None:
            return
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(self.timeout)
        sock.connect((self.host, self.port))
        self._sock = sock

    def close(self) -> None:
        if self._sock is not None:
            try:
                self._sock.close()
            finally:
                self._sock = None
                self._rx_buf.clear()

    def clear_input(self) -> None:
        self._rx_buf.clear()
        if self._sock is None:
            return
        self._sock.setblocking(False)
        try:
            while True:
                self._sock.recv(4096)
        except (BlockingIOError, OSError):
            pass
        finally:
            self._sock.settimeout(self.timeout)

    def write(self, data: bytes) -> None:
        if self._sock is None:
            raise BCM2Error("Socket UDP não está aberto")
        self._rx_buf.clear()
        self._sock.send(data)

    def read_exact(self, size: int) -> bytes:
        if self._sock is None:
            raise BCM2Error("Socket UDP não está aberto")
        while len(self._rx_buf) < size:
            try:
                pkt = self._sock.recv(max(4096, size))
            except socket.timeout as exc:
                raise BCM2TimeoutError(
                    f"Timeout UDP aguardando {size} bytes"
                ) from exc
            if not pkt:
                raise BCM2Error("Datagrama UDP vazio")
            self._rx_buf.extend(pkt)
            if len(self._rx_buf) > MAX_RX_BUFFER_BYTES:
                self._rx_buf.clear()
                raise BCM2ProtocolError(
                    f"Buffer de recepção excedeu {MAX_RX_BUFFER_BYTES} bytes"
                )
        out = bytes(self._rx_buf[:size])
        del self._rx_buf[:size]
        return out


@dataclass
class DigitalEvent:
    """Evento de entrada digital da pilha B2=10 (6 bytes por registro)."""

    input_number: int
    status: int
    milliseconds: int
    minutes: int


def _normalize_ranges(
    ranges: Optional[Iterable[Sequence[int]]],
) -> Optional[List[Tuple[int, int]]]:
    if ranges is None:
        return None
    normalized: List[Tuple[int, int]] = []
    for item in ranges:
        if len(item) != 2:
            raise ValueError("Cada faixa deve ser (inicio, fim)")
        start, end = int(item[0]), int(item[1])
        _assert_int(start, "início da faixa", 0, 0xFFFF)
        _assert_int(end, "fim da faixa", 0, 0xFFFF)
        if end < start:
            raise ValueError(f"Faixa inválida: {start}..{end}")
        normalized.append((start, end))
    return normalized


class BCM2Client:
    """
    Cliente Mestre para comunicação com CLPs BCM via protocolo BCM2.

    Uso básico:
        with BCM2Client(TcpTransport("192.0.2.10", 502)) as plc:
            print(plc.read_word(plc_addr=1, addr=0x8206))

        # Escrita exige opt-in explícito:
        with BCM2Client(TcpTransport("192.0.2.10", 502), writes_allowed=True) as plc:
            plc.write_word(plc_addr=1, addr=0x8208, value=0)
    """

    def __init__(
        self,
        transport: Transport,
        *,
        retries: int = 2,
        retry_on_crc: bool = True,
        strict_char_read_length: bool = False,
        debug: bool = False,
        writes_allowed: bool = False,
        allowed_address_ranges: Optional[Iterable[Sequence[int]]] = None,
        max_sync_bytes: int = DEFAULT_MAX_SYNC_BYTES,
    ) -> None:
        if transport is None or not hasattr(transport, "read_exact"):
            raise TypeError("transport inválido")
        _assert_int(retries, "retries", 0, 10)
        self.transport = transport
        self.retries = retries
        self.retry_on_crc = bool(retry_on_crc)
        # Nota: na DLL v3.0.7, BuildNewMessage define LEN=3 para função 0x02 mesmo
        # enviando 4 bytes de payload (func, plc, addr_lo, addr_hi). Use True se o
        # firmware do seu CLP exigir LEN=4 na função 0x02.
        self.strict_char_read_length = bool(strict_char_read_length)
        self.debug = bool(debug)
        self.writes_allowed = bool(writes_allowed)
        self.allowed_address_ranges = _normalize_ranges(allowed_address_ranges)
        _assert_int(max_sync_bytes, "max_sync_bytes", 2, 4096)
        self.max_sync_bytes = max_sync_bytes
        self._lock = threading.RLock()

    def open(self) -> None:
        self.transport.open()

    def close(self) -> None:
        self.transport.close()

    def __enter__(self) -> "BCM2Client":
        self.open()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _assert_write_allowed(self, addr: int, length: int) -> None:
        if not self.writes_allowed:
            raise BCM2WriteDeniedError(
                "Escrita desabilitada. Construa o cliente com writes_allowed=True "
                "e, de preferência, informe allowed_address_ranges."
            )
        if self.allowed_address_ranges is not None:
            last = addr + length - 1
            allowed = any(
                addr >= start and last <= end
                for start, end in self.allowed_address_ranges
            )
            if not allowed:
                raise BCM2WriteDeniedError(
                    f"Endereço 0x{addr:04X}..0x{last:04X} fora das faixas de escrita permitidas"
                )

    def _receive_frame(self) -> Tuple[int, int, bytes]:
        """Lê até encontrar o cabeçalho 0x05 0x64, tolerando bytes espúrios."""
        saw_start = False
        for _ in range(self.max_sync_bytes):
            b = self.transport.read_exact(1)[0]
            if b == 0x05:
                saw_start = True
                continue
            if saw_start and b == 0x64:
                length = self.transport.read_exact(1)[0]
                rest = self.transport.read_exact(length + 2)
                raw = bytes([0x05, 0x64, length]) + rest
                if self.debug:
                    print(f"[RX] {raw.hex(' ')}", file=sys.stderr)
                return decode_frame(raw)
            saw_start = False
        raise BCM2ProtocolError(
            "Cabeçalho 0x05 0x64 não encontrado dentro do limite de bytes"
        )

    def _transceive(
        self,
        frame: bytes,
        expected_func: Optional[int] = None,
        expected_plc: Optional[int] = None,
    ) -> Tuple[int, int, bytes]:
        last_exc: Optional[Exception] = None
        for attempt in range(self.retries + 1):
            try:
                self.transport.clear_input()
                if self.debug:
                    print(f"[TX] {frame.hex(' ')}", file=sys.stderr)
                self.transport.write(frame)
                func, plc_addr, data = self._receive_frame()

                if expected_func is not None and func != (expected_func & 0xFF):
                    raise BCM2ResponseMismatchError(
                        f"Função inesperada na resposta: 0x{func:02X} "
                        f"(esperado 0x{expected_func & 0xFF:02X})"
                    )
                if expected_plc is not None and plc_addr != expected_plc:
                    raise BCM2ResponseMismatchError(
                        f"Resposta do CLP {plc_addr} (esperado CLP {expected_plc})"
                    )
                return func, plc_addr, data
            except (BCM2TimeoutError, BCM2CrcError, BCM2ResponseMismatchError) as exc:
                retryable = (
                    isinstance(exc, BCM2TimeoutError)
                    or (self.retry_on_crc and isinstance(exc, BCM2CrcError))
                    or isinstance(exc, BCM2ResponseMismatchError)
                )
                last_exc = exc
                if not retryable or attempt >= self.retries:
                    raise
                if self.debug:
                    print(
                        f"[RETRY {attempt + 1}/{self.retries}] {exc}", file=sys.stderr
                    )
        assert last_exc is not None
        raise last_exc

    def transceive(
        self,
        frame: bytes,
        expected_func: Optional[int] = None,
        expected_plc: Optional[int] = None,
    ) -> Tuple[int, int, bytes]:
        """Envia um quadro BCM2 e devolve a resposta validada."""
        with self._lock:
            return self._transceive(frame, expected_func, expected_plc)

    # ------------------------------------------------------------------
    # Tags PLC simples (N2 = 1, 2, 3, 10)
    # ------------------------------------------------------------------

    def read_port(self, plc_addr: int, port_addr: int) -> int:
        """Lê porta de entrada/saída (N2=1, função 0x01). Retorna 0..255."""
        frame = encode_frame(BCM2Function.READ_PORT, plc_addr, port_addr, addr_size=1)
        _, _, data = self.transceive(
            frame, BCM2Function.READ_PORT, plc_addr
        )
        if len(data) < 1:
            raise BCM2ProtocolError("Resposta curta para read_port")
        return data[0]

    def write_port(self, plc_addr: int, port_addr: int, value: int) -> None:
        """Escreve em porta de entrada/saída (N2=1, função 0x11)."""
        _assert_int(value, "valor da porta", 0, 0xFF)
        self._assert_write_allowed(port_addr, 1)
        frame = encode_frame(
            BCM2Function.WRITE_PORT,
            plc_addr,
            port_addr,
            bytes([value]),
            addr_size=1,
        )
        self.transceive(frame, BCM2Function.WRITE_PORT, plc_addr)

    def read_char(self, plc_addr: int, addr: int) -> int:
        """Lê um byte/caractere (N2=2, função 0x02). Retorna 0..255."""
        length_override = None if self.strict_char_read_length else 3
        frame = encode_frame(
            BCM2Function.READ_CHAR,
            plc_addr,
            addr,
            addr_size=2,
            length_override=length_override,
        )
        _, _, data = self.transceive(frame, BCM2Function.READ_CHAR, plc_addr)
        if len(data) < 1:
            raise BCM2ProtocolError("Resposta curta para read_char")
        return data[0]

    def write_char(self, plc_addr: int, addr: int, value: int) -> None:
        """Escreve um byte/caractere (função 0x12)."""
        _assert_int(value, "valor char", 0, 0xFF)
        self._assert_write_allowed(addr, 1)
        frame = encode_frame(
            BCM2Function.WRITE_CHAR,
            plc_addr,
            addr,
            bytes([value]),
            addr_size=2,
        )
        self.transceive(frame, BCM2Function.WRITE_CHAR, plc_addr)

    def read_word(self, plc_addr: int, addr: int) -> int:
        """Lê uma variável Word de 16 bits sem sinal (N2=3, função 0x03)."""
        frame = encode_frame(BCM2Function.READ_WORD, plc_addr, addr, addr_size=2)
        _, _, data = self.transceive(frame, BCM2Function.READ_WORD, plc_addr)
        if len(data) < 2:
            raise BCM2ProtocolError("Resposta curta para read_word")
        return struct.unpack_from("<H", data, 0)[0]

    def write_word(self, plc_addr: int, addr: int, value: int) -> None:
        """Escreve uma variável Word de 16 bits (N2=3, função 0x13)."""
        _assert_int(value, "valor word", 0, 0xFFFF)
        self._assert_write_allowed(addr, 2)
        frame = encode_frame(
            BCM2Function.WRITE_WORD,
            plc_addr,
            addr,
            struct.pack("<H", value),
            addr_size=2,
        )
        self.transceive(frame, BCM2Function.WRITE_WORD, plc_addr)

    def sync_clock(
        self, plc_addr: int, when: Optional[datetime.datetime] = None
    ) -> None:
        """Sincroniza o relógio do CLP (N2=10, função 0x1C)."""
        dt = when or datetime.datetime.now()
        # Python weekday(): Segunda=0..Domingo=6 -> Windows SYSTEMTIME: Domingo=0..Sábado=6
        win_weekday = (dt.weekday() + 1) % 7
        payload = bytes(
            [
                dt.year % 100,
                dt.month,
                dt.day,
                dt.hour,
                dt.minute,
                dt.second,
                win_weekday,
            ]
        )
        frame = encode_frame(
            BCM2Function.SYNC_CLOCK,
            plc_addr,
            extra_data=payload,
            include_addr=False,
        )
        self.transceive(frame, BCM2Function.SYNC_CLOCK, plc_addr)

    # ------------------------------------------------------------------
    # Tags Bloco (B2 = 5, 6, 7, 8)
    # ------------------------------------------------------------------

    def _read_bytes_block(
        self, func: BCM2Function, plc_addr: int, addr: int, count: int
    ) -> bytes:
        _assert_int(count, "count", 1, MAX_BLOCK_BYTES)
        frame = encode_frame(
            func, plc_addr, addr, bytes([count]), addr_size=2
        )
        _, _, data = self.transceive(frame, func, plc_addr)
        if len(data) < count:
            raise BCM2ProtocolError(
                f"Bloco incompleto: esperados {count} bytes, recebidos {len(data)}"
            )
        return data[:count]

    def _write_bytes_block(
        self, func: BCM2Function, plc_addr: int, addr: int, values: bytes
    ) -> None:
        if not isinstance(values, (bytes, bytearray)):
            raise TypeError("values deve ser bytes")
        raw = bytes(values)
        _assert_int(len(raw), "tamanho do bloco", 1, MAX_BLOCK_BYTES)
        self._assert_write_allowed(addr, len(raw))
        frame = encode_frame(func, plc_addr, addr, raw, addr_size=2)
        self.transceive(frame, func, plc_addr)

    def read_ram_bytes(self, plc_addr: int, addr: int, count: int) -> bytes:
        """Lê bloco de bytes da RAM da CPU (B2=5, função 0x05)."""
        return self._read_bytes_block(BCM2Function.READ_RAM_BLOCK, plc_addr, addr, count)

    def write_ram_bytes(self, plc_addr: int, addr: int, values: bytes) -> None:
        """Escreve bloco de bytes na RAM da CPU (B2=5, função 0x15)."""
        self._write_bytes_block(BCM2Function.WRITE_RAM_BLOCK, plc_addr, addr, values)

    def read_eeprom_bytes(self, plc_addr: int, addr: int, count: int) -> bytes:
        """Lê bloco de bytes da EEPROM (B2=6, função 0x06)."""
        return self._read_bytes_block(
            BCM2Function.READ_EEPROM_BLOCK, plc_addr, addr, count
        )

    def read_isi_bytes(self, plc_addr: int, addr: int, count: int) -> bytes:
        """Lê bloco de bytes da ISI (B2=7, função 0x07)."""
        return self._read_bytes_block(BCM2Function.READ_ISI_BLOCK, plc_addr, addr, count)

    def write_isi_bytes(self, plc_addr: int, addr: int, values: bytes) -> None:
        """Escreve bloco de bytes na ISI (B2=7, função 0x17)."""
        self._write_bytes_block(BCM2Function.WRITE_ISI_BLOCK, plc_addr, addr, values)

    def read_ram_words(self, plc_addr: int, addr: int, count: int) -> List[int]:
        """Lê bloco de Words de 16 bits da RAM da CPU (B2=8, função 0x05)."""
        _assert_int(count, "count (words)", 1, MAX_BLOCK_WORDS)
        raw = self.read_ram_bytes(plc_addr, addr, count * 2)
        return [struct.unpack_from("<H", raw, i * 2)[0] for i in range(count)]

    def write_ram_words(
        self, plc_addr: int, addr: int, values: Sequence[int]
    ) -> None:
        """Escreve bloco de Words de 16 bits na RAM da CPU (B2=8, função 0x15)."""
        values = list(values)
        _assert_int(len(values), "count (words)", 1, MAX_BLOCK_WORDS)
        normalized = [
            _assert_int(value, f"valor[{index}]", 0, 0xFFFF)
            for index, value in enumerate(values)
        ]
        raw = b"".join(struct.pack("<H", value) for value in normalized)
        self.write_ram_bytes(plc_addr, addr, raw)

    # ------------------------------------------------------------------
    # Recursos especiais documentados no manual BCM2_MasterSlave
    # ------------------------------------------------------------------

    def read_digital_events(
        self,
        plc_addr: int,
        write_ptr_addr: int,
        read_ptr_addr: int,
        *,
        clear_stack: bool = True,
    ) -> List[DigitalEvent]:
        """
        Lê eventos de entradas digitais da pilha do CLP (equivalente ao Tag B2=10).

        Cada evento ocupa 6 bytes na memória do CLP e, após a leitura, o driver
        iguala o ponteiro de escrita ao ponteiro de leitura.
        """
        with self._lock:
            if clear_stack:
                self._assert_write_allowed(write_ptr_addr, 2)
            w_ptr = self.read_word(plc_addr, write_ptr_addr)
            r_ptr = self.read_word(plc_addr, read_ptr_addr)
            if w_ptr <= r_ptr:
                return []

            byte_len = w_ptr - r_ptr
            if byte_len % 6 != 0:
                raise BCM2ProtocolError(
                    f"Tamanho da pilha de eventos ({byte_len}) não é múltiplo de 6 bytes"
                )

            events: List[DigitalEvent] = []
            offset = 0
            while offset < byte_len:
                chunk_len = min(246, byte_len - offset)  # múltiplo de 6 <= 248
                raw = self.read_ram_bytes(plc_addr, r_ptr + offset, chunk_len)
                if len(raw) % 6 != 0:
                    raise BCM2ProtocolError(
                        f"Bloco de eventos com tamanho inválido ({len(raw)})"
                    )
                for i in range(0, len(raw), 6):
                    input_num = raw[i] | (raw[i + 1] << 8)
                    status = raw[i + 2]
                    millis = (raw[i + 3] << 8) | raw[i + 4]
                    minutes = raw[i + 5] & 0x7F
                    events.append(
                        DigitalEvent(
                            input_number=input_num,
                            status=status,
                            milliseconds=millis,
                            minutes=minutes,
                        )
                    )
                offset += chunk_len

            if clear_stack:
                self.write_word(plc_addr, write_ptr_addr, r_ptr)
            return events


def decode_soe_time_base(w_low: int, w_high: int) -> datetime.datetime:
    """Converte W06/W07 ou W08/W09 (30 bits desde 01/01/1998 00:00:00) em datetime UTC."""
    _assert_int(w_low, "w_low", 0, 0xFFFF)
    _assert_int(w_high, "w_high", 0, 0x3FFF)
    seconds = ((w_high & 0x3FFF) << 16) | (w_low & 0xFFFF)
    return SOE_EPOCH + datetime.timedelta(seconds=seconds)


def encode_soe_time_base(dt: datetime.datetime) -> Tuple[int, int]:
    """Converte um datetime no par (W_low, W_high) da base de tempo SOE (UTC)."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    seconds = int((dt - SOE_EPOCH).total_seconds()) & 0x3FFFFFFF
    return seconds & 0xFFFF, (seconds >> 16) & 0x3FFF


if __name__ == "__main__":
    print("Módulo bcm2_plc carregado com sucesso.")
