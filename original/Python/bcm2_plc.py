"""
Cliente de comunicação BCM2 Mestre-Escravo para CLPs da marca BCM.

Reproduz em Python o protocolo de comunicação implementado por
BCM2_MasterSlave.dll (v3.0.7), com suporte a Serial (RS-232/RS-485)
e Ethernet (TCP/IP e UDP/IP).

Formato do quadro no fio:
    [0x05, 0x64, LEN, FUNC, PLC_ADDR, ...DATA..., CRC_LSB, CRC_MSB]

Onde:
    - 0x05, 0x64: bytes de sincronismo do cabeçalho.
    - LEN: quantidade de bytes após LEN (excluindo os 2 bytes de CRC).
    - FUNC: código de função BCM2 (ex.: 0x01..0x07 leitura, 0x11..0x17 escrita, 0x1C relógio).
            Na resposta, se (FUNC & 0x40) != 0, o CLP retornou erro.
    - CRC_LSB, CRC_MSB: CRC-16/MODBUS (polinômio 0xA001 refletido, inicial 0xFFFF),
      calculado apenas sobre os bytes a partir de FUNC (índice 3 até antes do CRC).
"""

from __future__ import annotations

import datetime
import socket
import struct
import sys
from dataclasses import dataclass
from enum import IntEnum
from typing import Iterable, List, Optional, Protocol, Sequence, Tuple

try:
    import serial  # type: ignore
except ImportError:  # pragma: no cover
    serial = None


SOE_EPOCH = datetime.datetime(1998, 1, 1, 0, 0, 0)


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
    if not (1 <= plc_addr <= 126):
        raise ValueError(f"Endereço de CLP inválido: {plc_addr} (esperado 1..126)")

    payload = bytearray([func & 0xFF, plc_addr & 0xFF])
    if include_addr:
        if addr_size == 1:
            payload.append(addr & 0xFF)
        elif addr_size == 2:
            payload.extend(struct.pack("<H", addr & 0xFFFF))
        else:
            raise ValueError(f"addr_size inválido: {addr_size}")
    payload.extend(extra_data)

    length_byte = len(payload) if length_override is None else (length_override & 0xFF)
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

    func = body[0]
    plc_addr = body[1]
    if func & 0x40:
        raise BCM2ProtocolError(
            f"CLP {plc_addr} retornou erro na função 0x{func:02X}", status_code=func
        )
    return func, plc_addr, body[2:]


class Transport(Protocol):
    """Interface de camada física (Serial, TCP, UDP)."""

    def open(self) -> None: ...
    def close(self) -> None: ...
    def clear_input(self) -> None: ...
    def write(self, data: bytes) -> None: ...
    def read_exact(self, size: int) -> bytes: ...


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
        self.port = port
        self.baudrate = baudrate
        self.bytesize = bytesize
        self.parity = parity
        self.stopbits = stopbits
        self.timeout = timeout
        self.suppress_echo = suppress_echo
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
            self._ser.close()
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
        self.host = host
        self.port = port
        self.timeout = timeout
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
    """Transporte Ethernet UDP/IP."""

    def __init__(self, host: str, port: int = 502, timeout: float = 1.0) -> None:
        self.host = host
        self.port = port
        self.timeout = timeout
        self._sock: Optional[socket.socket] = None
        self._rx_buf = bytearray()

    def open(self) -> None:
        if self._sock is not None:
            return
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(self.timeout)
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
                self._sock.recvfrom(2048)
        except (BlockingIOError, OSError):
            pass
        finally:
            self._sock.settimeout(self.timeout)

    def write(self, data: bytes) -> None:
        if self._sock is None:
            raise BCM2Error("Socket UDP não está aberto")
        self._rx_buf.clear()
        self._sock.sendto(data, (self.host, self.port))

    def read_exact(self, size: int) -> bytes:
        if self._sock is None:
            raise BCM2Error("Socket UDP não está aberto")
        while len(self._rx_buf) < size:
            try:
                pkt, _ = self._sock.recvfrom(4096)
            except socket.timeout as exc:
                raise BCM2TimeoutError(
                    f"Timeout UDP aguardando {size} bytes"
                ) from exc
            self._rx_buf.extend(pkt)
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


class BCM2Client:
    """
    Cliente Mestre para comunicação com CLPs BCM via protocolo BCM2.

    Uso básico:
        with BCM2Client(SerialTransport("COM1", baudrate=9600)) as plc:
            word = plc.read_word(plc_addr=1, addr=0x8206)
            plc.write_word(plc_addr=1, addr=0x8208, value=0)
    """

    def __init__(
        self,
        transport: Transport,
        *,
        retries: int = 2,
        strict_char_read_length: bool = False,
        debug: bool = False,
    ) -> None:
        self.transport = transport
        self.retries = max(0, retries)
        # Nota: na DLL v3.0.7, BuildNewMessage define LEN=3 para função 0x02 mesmo
        # enviando 4 bytes de payload (func, plc, addr_lo, addr_hi). Use True se o
        # firmware do seu CLP exigir LEN=4 na função 0x02.
        self.strict_char_read_length = strict_char_read_length
        self.debug = debug

    def open(self) -> None:
        self.transport.open()

    def close(self) -> None:
        self.transport.close()

    def __enter__(self) -> "BCM2Client":
        self.open()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _receive_frame(self, max_sync_attempts: int = 10) -> Tuple[int, int, bytes]:
        for _ in range(max_sync_attempts):
            b0 = self.transport.read_exact(1)[0]
            if b0 != 0x05:
                continue
            b1 = self.transport.read_exact(1)[0]
            if b1 != 0x64:
                raise BCM2ProtocolError(
                    f"Segundo byte de cabeçalho inesperado: 0x{b1:02X} (esperado 0x64)"
                )
            length = self.transport.read_exact(1)[0]
            rest = self.transport.read_exact(length + 2)
            raw = bytes([0x05, 0x64, length]) + rest
            if self.debug:
                print(f"[RX] {raw.hex(' ')}", file=sys.stderr)
            return decode_frame(raw)

        raise BCM2ProtocolError(
            "Cabeçalho 0x05 0x64 não encontrado dentro do limite de tentativas"
        )

    def transceive(self, frame: bytes) -> Tuple[int, int, bytes]:
        """Envia um quadro BCM2 e aguarda a resposta com retentativas em timeout."""
        last_exc: Optional[Exception] = None
        for attempt in range(self.retries + 1):
            try:
                self.transport.clear_input()
                if self.debug:
                    print(f"[TX] {frame.hex(' ')}", file=sys.stderr)
                self.transport.write(frame)
                return self._receive_frame()
            except BCM2TimeoutError as exc:
                last_exc = exc
                if attempt >= self.retries:
                    raise
        assert last_exc is not None
        raise last_exc

    # ------------------------------------------------------------------
    # Tags PLC simples (N2 = 1, 2, 3, 10)
    # ------------------------------------------------------------------

    def read_port(self, plc_addr: int, port_addr: int) -> int:
        """Lê porta de entrada/saída (N2=1, função 0x01). Retorna 0..255."""
        frame = encode_frame(BCM2Function.READ_PORT, plc_addr, port_addr, addr_size=1)
        _, _, data = self.transceive(frame)
        if len(data) < 1:
            raise BCM2ProtocolError("Resposta curta para read_port")
        return data[0]

    def write_port(self, plc_addr: int, port_addr: int, value: int) -> None:
        """Escreve em porta de entrada/saída (N2=1, função 0x11)."""
        frame = encode_frame(
            BCM2Function.WRITE_PORT,
            plc_addr,
            port_addr,
            bytes([value & 0xFF]),
            addr_size=1,
        )
        self.transceive(frame)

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
        _, _, data = self.transceive(frame)
        if len(data) < 1:
            raise BCM2ProtocolError("Resposta curta para read_char")
        return data[0]

    def write_char(self, plc_addr: int, addr: int, value: int) -> None:
        """Escreve um byte/caractere (função 0x12)."""
        frame = encode_frame(
            BCM2Function.WRITE_CHAR,
            plc_addr,
            addr,
            bytes([value & 0xFF]),
            addr_size=2,
        )
        self.transceive(frame)

    def read_word(self, plc_addr: int, addr: int) -> int:
        """Lê uma variável Word de 16 bits sem sinal (N2=3, função 0x03)."""
        frame = encode_frame(BCM2Function.READ_WORD, plc_addr, addr, addr_size=2)
        _, _, data = self.transceive(frame)
        if len(data) < 2:
            raise BCM2ProtocolError("Resposta curta para read_word")
        return struct.unpack_from("<H", data, 0)[0]

    def write_word(self, plc_addr: int, addr: int, value: int) -> None:
        """Escreve uma variável Word de 16 bits (N2=3, função 0x13)."""
        frame = encode_frame(
            BCM2Function.WRITE_WORD,
            plc_addr,
            addr,
            struct.pack("<H", value & 0xFFFF),
            addr_size=2,
        )
        self.transceive(frame)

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
        self.transceive(frame)

    # ------------------------------------------------------------------
    # Tags Bloco (B2 = 5, 6, 7, 8)
    # ------------------------------------------------------------------

    def _read_bytes_block(
        self, func: BCM2Function, plc_addr: int, addr: int, count: int
    ) -> bytes:
        if not (1 <= count <= 248):
            raise ValueError(f"count deve ser 1..248 bytes (recebido {count})")
        frame = encode_frame(
            func, plc_addr, addr, bytes([count & 0xFF]), addr_size=2
        )
        _, _, data = self.transceive(frame)
        if len(data) < count:
            raise BCM2ProtocolError(
                f"Bloco incompleto: esperados {count} bytes, recebidos {len(data)}"
            )
        return data[:count]

    def _write_bytes_block(
        self, func: BCM2Function, plc_addr: int, addr: int, values: bytes
    ) -> None:
        if not (1 <= len(values) <= 248):
            raise ValueError(f"Tamanho do bloco deve ser 1..248 bytes (recebido {len(values)})")
        frame = encode_frame(func, plc_addr, addr, values, addr_size=2)
        self.transceive(frame)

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
        if not (1 <= count <= 124):
            raise ValueError(f"count deve ser 1..124 Words (recebido {count})")
        raw = self.read_ram_bytes(plc_addr, addr, count * 2)
        return [struct.unpack_from("<H", raw, i * 2)[0] for i in range(count)]

    def write_ram_words(
        self, plc_addr: int, addr: int, values: Sequence[int]
    ) -> None:
        """Escreve bloco de Words de 16 bits na RAM da CPU (B2=8, função 0x15)."""
        if not (1 <= len(values) <= 124):
            raise ValueError(f"count deve ser 1..124 Words (recebido {len(values)})")
        raw = b"".join(struct.pack("<H", v & 0xFFFF) for v in values)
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
    """Converte W06/W07 ou W08/W09 (30 bits desde 01/01/1998 00:00:00) em datetime."""
    seconds = ((w_high & 0x3FFF) << 16) | (w_low & 0xFFFF)
    return SOE_EPOCH + datetime.timedelta(seconds=seconds)


def encode_soe_time_base(dt: datetime.datetime) -> Tuple[int, int]:
    """Converte um datetime no par (W_low, W_high) da base de tempo SOE."""
    seconds = int((dt - SOE_EPOCH).total_seconds()) & 0x3FFFFFFF
    return seconds & 0xFFFF, (seconds >> 16) & 0x3FFF


if __name__ == "__main__":
    # Exemplo rápido de uso via TCP (ou substitua por SerialTransport("COM1", 9600)):
    # with BCM2Client(TcpTransport("192.168.0.10", 502)) as plc:
    #     print("Word:", plc.read_word(1, 0x8206))
    print("Módulo bcm2_plc carregado com sucesso.")
