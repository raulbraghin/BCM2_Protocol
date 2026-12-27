"""Testes da biblioteca e do CLI BCM2 (Python).

Executar em nova_versao/Python:
    python -m unittest discover -s test -v
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import unittest
from pathlib import Path

RAIZ = Path(__file__).resolve().parents[1]  # nova_versao/Python
sys.path.insert(0, str(RAIZ))

from bcm2_plc import (  # noqa: E402
    BCM2Client,
    BCM2CrcError,
    BCM2ResponseMismatchError,
    BCM2TimeoutError,
    BCM2WriteDeniedError,
    SerialTransport,
    crc16_modbus,
    decode_frame,
    decode_soe_time_base,
    encode_frame,
    encode_soe_time_base,
)
import ler_clp  # noqa: E402

VETORES = json.loads(
    (Path(__file__).resolve().parents[2] / "testes" / "vetores_conformidade.json")
    .read_text(encoding="utf-8")
)


def response_frame(func: int, plc: int, data: bytes = b"") -> bytes:
    corpo = bytes([func, plc]) + bytes(data)
    crc = crc16_modbus(corpo)
    return bytes([0x05, 0x64, len(corpo)]) + corpo + crc.to_bytes(2, "little")


class FakeTransport:
    """Transporte falso: responde de forma síncrona a cada escrita."""

    def __init__(self, responder):
        self.responder = responder
        self.queue = bytearray()
        self.sent = []
        self.open_count = 0

    def open(self) -> None:
        self.open_count += 1

    def close(self) -> None:
        pass

    def clear_input(self) -> None:
        self.queue.clear()

    def write(self, data: bytes) -> None:
        self.sent.append(bytes(data))
        resposta = self.responder(bytes(data), len(self.sent))
        if resposta:
            self.queue.extend(resposta)

    def read_exact(self, size: int) -> bytes:
        if len(self.queue) < size:
            raise BCM2TimeoutError(
                f"timeout fake (faltam {size - len(self.queue)} bytes)"
            )
        out = bytes(self.queue[:size])
        del self.queue[:size]
        return out


class ProtocoloTests(unittest.TestCase):
    def test_crc_vetores(self) -> None:
        for vetor in VETORES["crc16"]:
            dados = bytes.fromhex(vetor["dados_hex"])
            self.assertEqual(
                crc16_modbus(dados),
                int(vetor["esperado"], 16),
                vetor["dados_hex"] or "<vazio>",
            )

    def test_encode_vetores(self) -> None:
        for vetor in VETORES["quadros"]:
            quadro = encode_frame(
                vetor["funcao"],
                vetor["plc"],
                vetor["addr"],
                bytes.fromhex(vetor["extra_hex"]),
                addr_size=vetor["addr_size"],
                include_addr=vetor["include_addr"],
                length_override=vetor["length_override"],
            )
            self.assertEqual(quadro.hex().upper(), vetor["quadro_hex"], vetor["nome"])

    def test_decode_vetores(self) -> None:
        for vetor in VETORES["quadros"]:
            func, plc, data = decode_frame(bytes.fromhex(vetor["quadro_hex"]))
            self.assertEqual(func, vetor["funcao"], vetor["nome"])
            self.assertEqual(plc, vetor["plc"], vetor["nome"])
            if vetor["include_addr"]:
                tamanho = vetor["addr_size"]
                endereco = vetor["addr"].to_bytes(tamanho, "little")
            else:
                tamanho = 0
                endereco = b""
            self.assertEqual(
                data,
                endereco + bytes.fromhex(vetor["extra_hex"]),
                vetor["nome"],
            )

    def test_encode_rejeita_fora_de_faixa(self) -> None:
        with self.assertRaises(ValueError):
            encode_frame(0x03, 1, -1)
        with self.assertRaises(ValueError):
            encode_frame(0x03, 1, 0x10000)
        with self.assertRaises(ValueError):
            encode_frame(0x01, 1, 0x100, addr_size=1)
        with self.assertRaises(ValueError):
            encode_frame(0x03, 0, 0)
        with self.assertRaises(ValueError):
            encode_frame(0x03, 127, 0)

    def test_soe(self) -> None:
        for vetor in VETORES["soe"]:
            from datetime import datetime, timezone

            data = datetime.fromisoformat(vetor["iso"].replace("Z", "+00:00"))
            low, high = encode_soe_time_base(data)
            self.assertEqual((low, high), (vetor["low"], vetor["high"]), vetor["iso"])
            self.assertEqual(
                decode_soe_time_base(low, high).astimezone(timezone.utc),
                data,
            )


class ClienteTests(unittest.TestCase):
    def test_read_word(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x03, 1, b"\x34\x12"))
        cliente = BCM2Client(transporte)
        self.assertEqual(cliente.read_word(1, 0x9528), 0x1234)
        self.assertEqual(len(transporte.sent), 1)
        self.assertEqual(
            transporte.sent[0].hex().upper(), "056404030128958FCF"
        )

    def test_resposta_com_flag_0x20(self) -> None:
        # CLPs reais respondem com a função da requisição OR 0x20 (ex.: 0x23/0x25).
        transporte = FakeTransport(lambda *_: response_frame(0x23, 1, b"\x2f\x00"))
        cliente = BCM2Client(transporte)
        self.assertEqual(cliente.read_word(1, 4722), 47)

        transporte_bloco = FakeTransport(
            lambda *_: response_frame(0x25, 1, b"\x2f\x00\x14\x00")
        )
        cliente_bloco = BCM2Client(transporte_bloco)
        self.assertEqual(cliente_bloco.read_ram_words(1, 4722, 2), [47, 20])

    def test_resposta_de_outro_plc(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x03, 2, b"\x00\x00"))
        cliente = BCM2Client(transporte, retries=1)
        with self.assertRaises(BCM2ResponseMismatchError):
            cliente.read_word(1, 0x9528)
        self.assertEqual(len(transporte.sent), 2)

    def test_eco_atrasado(self) -> None:
        def responder(_frame, chamada):
            if chamada == 1:
                return response_frame(0x03, 3, b"\x11\x11")
            return response_frame(0x03, 1, b"\x22\x22")

        transporte = FakeTransport(responder)
        cliente = BCM2Client(transporte, retries=1)
        self.assertEqual(cliente.read_word(1, 0x9528), 0x2222)
        self.assertEqual(len(transporte.sent), 2)

    def test_crc_retentado(self) -> None:
        def responder(_frame, chamada):
            bom = response_frame(0x03, 1, b"\xf4\x01")
            if chamada == 1:
                ruim = bytearray(bom)
                ruim[-1] ^= 0xFF
                return bytes(ruim)
            return bom

        transporte = FakeTransport(responder)
        cliente = BCM2Client(transporte, retries=1)
        self.assertEqual(cliente.read_word(1, 0x9528), 500)
        self.assertEqual(len(transporte.sent), 2)

    def test_timeout_retentado(self) -> None:
        def responder(_frame, chamada):
            return None if chamada == 1 else response_frame(0x03, 1, b"\x0a\x00")

        transporte = FakeTransport(responder)
        cliente = BCM2Client(transporte, retries=2)
        self.assertEqual(cliente.read_word(1, 0x9528), 10)
        self.assertEqual(len(transporte.sent), 2)

    def test_ressincronizacao(self) -> None:
        quadro = response_frame(0x03, 1, b"\x2a\x00")
        transporte = FakeTransport(
            lambda *_: b"\x00\x05\x11\x64\x00" + quadro
        )
        cliente = BCM2Client(transporte)
        self.assertEqual(cliente.read_word(1, 0x9528), 42)

    def test_erro_do_clp_nao_retenta(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x43, 1))
        cliente = BCM2Client(transporte, retries=3)
        with self.assertRaises(Exception):
            cliente.read_word(1, 0x9528)
        self.assertEqual(len(transporte.sent), 1)

    def test_read_ram_words(self) -> None:
        transporte = FakeTransport(
            lambda *_: response_frame(0x05, 1, b"\x01\x00\x02\x00")
        )
        cliente = BCM2Client(transporte)
        self.assertEqual(cliente.read_ram_words(1, 0x9528, 2), [1, 2])

    def test_concorrencia_serializada(self) -> None:
        def responder(frame, _chamada):
            addr = int.from_bytes(frame[5:7], "little")
            return response_frame(0x03, 1, bytes([addr & 0xFF, 0x00]))

        transporte = FakeTransport(responder)
        cliente = BCM2Client(transporte)
        resultados = {}

        def ler(nome: str, addr: int) -> None:
            resultados[nome] = cliente.read_word(1, addr)

        threads = [
            threading.Thread(target=ler, args=("a", 0x9528)),
            threading.Thread(target=ler, args=("b", 0x952A)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(resultados, {"a": 0x28, "b": 0x2A})

    def test_escrita_negada_por_padrao(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x13, 1))
        cliente = BCM2Client(transporte)
        with self.assertRaises(BCM2WriteDeniedError):
            cliente.write_word(1, 0x9528, 10)
        self.assertEqual(transporte.sent, [])

    def test_faixa_de_escrita(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x13, 1))
        cliente = BCM2Client(
            transporte,
            writes_allowed=True,
            allowed_address_ranges=[(0x9000, 0x9FFF)],
        )
        cliente.write_word(1, 0x9528, 10)
        with self.assertRaises(BCM2WriteDeniedError):
            cliente.write_word(1, 0x1000, 10)
        self.assertEqual(len(transporte.sent), 1)

    def test_write_word_quadro(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x13, 1, b"\xf4\x01"))
        cliente = BCM2Client(transporte, writes_allowed=True)
        cliente.write_word(1, 0x9528, 500)
        self.assertEqual(
            transporte.sent[0].hex().upper(), "05640613012895F401A1F4"
        )

    def test_bloco_fora_de_faixa(self) -> None:
        transporte = FakeTransport(lambda *_: response_frame(0x05, 1))
        cliente = BCM2Client(transporte)
        with self.assertRaises(ValueError):
            cliente.read_ram_bytes(1, 0x1000, 249)
        self.assertEqual(transporte.sent, [])

    def test_paridade_serial(self) -> None:
        self.assertEqual(
            SerialTransport("COM1", 9600, 8, "N", 1).parity, "N"
        )
        with self.assertRaises(ValueError):
            SerialTransport("COM1", 9600, 8, "X", 1)


class CliTests(unittest.TestCase):
    def test_parse_addr(self) -> None:
        self.assertEqual(ler_clp.parse_addr("0x9528"), 0x9528)
        self.assertEqual(ler_clp.parse_addr("38184"), 38184)
        for invalido in ("-2", "70000", "0x10000", "abc", ""):
            with self.assertRaises(ValueError):
                ler_clp.parse_addr(invalido)

    def test_faixas_por_tipo(self) -> None:
        with self.assertRaises(ValueError):
            ler_clp.validate_range("port", 0x100, 1)
        with self.assertRaises(ValueError):
            ler_clp.validate_range("words", 0xFFFF, 2)
        with self.assertRaises(ValueError):
            ler_clp.validate_range("words", 0x9528, 125)
        ler_clp.validate_range("words", 0x9528, 4)

    def test_valores_sem_truncamento(self) -> None:
        with self.assertRaises(ValueError):
            ler_clp.validate_values("word", [70000])
        with self.assertRaises(ValueError):
            ler_clp.validate_values("word", [-1])
        with self.assertRaises(ValueError):
            ler_clp.validate_values("bytes", [256])
        with self.assertRaises(ValueError):
            ler_clp.validate_values("eeprom", [1])
        ler_clp.validate_values("word", [65535])

    def test_tabela_de_tags(self) -> None:
        import tempfile

        with tempfile.NamedTemporaryFile(
            "w", suffix=".json", delete=False, encoding="utf-8"
        ) as handle:
            json.dump(
                {
                    "tags": {
                        "setpoint": {
                            "type": "word",
                            "address": "0x9528",
                            "access": "rw",
                            "min": 0,
                            "max": 1000,
                        },
                        "medida": {
                            "type": "words",
                            "address": "0x9600",
                            "count": 4,
                            "access": "r",
                        },
                    }
                },
                handle,
            )
            caminho = handle.name

        try:
            tags = ler_clp.load_tag_table(caminho)
            parser = ler_clp.build_parser()

            leitura = parser.parse_args(["--tags", caminho, "--tag", "medida", "--json"])
            ler_clp.apply_tag(leitura, tags)
            self.assertEqual(leitura.type, "words")
            self.assertEqual(leitura.addr, 0x9600)
            self.assertEqual(leitura.count, 4)

            escrita = parser.parse_args(
                ["--tags", caminho, "--tag", "setpoint", "--write", "--json"]
            )
            ler_clp.apply_tag(escrita, tags)
            ler_clp.enforce_tag_policy(escrita, [100])
            with self.assertRaises(BCM2WriteDeniedError):
                ler_clp.enforce_tag_policy(escrita, [2000])

            somente_leitura = parser.parse_args(
                ["--tags", caminho, "--tag", "medida", "--write", "--json"]
            )
            ler_clp.apply_tag(somente_leitura, tags)
            with self.assertRaises(BCM2WriteDeniedError):
                ler_clp.enforce_tag_policy(somente_leitura, [1])
        finally:
            Path(caminho).unlink(missing_ok=True)

    def test_verificacao_de_escrita(self) -> None:
        class FakePlc:
            def __init__(self, valor):
                self.valor = valor

            def read_word(self, _plc, _addr):
                return self.valor

        registro = {
            "type": "word",
            "address": 0x9528,
            "count": 1,
            "values": [500],
        }
        self.assertTrue(ler_clp.verificar_escrita(FakePlc(500), 1, registro)["ok"])
        self.assertFalse(ler_clp.verificar_escrita(FakePlc(501), 1, registro)["ok"])

    def test_envelope_utc_e_redact(self) -> None:
        parser = ler_clp.build_parser()
        args = parser.parse_args(["--json"])
        envelope = ler_clp._build_json_envelope(args, ok=True, results=[])
        self.assertEqual(envelope["schema_version"], 1)
        self.assertTrue(envelope["timestamp"].endswith("Z"))
        self.assertEqual(envelope["ip"], ler_clp.DEFAULT_IP)

        args_redigido = parser.parse_args(["--json", "--redact"])
        oculto = ler_clp._build_json_envelope(args_redigido, ok=True, results=[])
        self.assertIsNone(oculto["ip"])
        self.assertIsNone(oculto["port"])

    def test_argparse_erro_nao_encerra_processo(self) -> None:
        with self.assertRaises(ValueError):
            ler_clp.build_parser().parse_args(["--port", "abc"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
