"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
    BCM2Client,
    BCM2CrcError,
    BCM2ResponseMismatchError,
    BCM2TimeoutError,
    BCM2WriteDeniedError,
    SerialTransport,
    crc16Modbus,
    decodeFrame,
    decodeSoeTimeBase,
    encodeFrame,
    encodeSoeTimeBase,
} = require("../bcm2_plc");

const ler = require("../ler_clp");

const VETORES = JSON.parse(
    fs.readFileSync(
        path.join(__dirname, "..", "..", "testes", "vetores_conformidade.json"),
        "utf8",
    ),
);

function responseFrame(func, plc, data = Buffer.alloc(0)) {
    const body = Buffer.concat([Buffer.from([func, plc]), Buffer.from(data)]);
    const crc = crc16Modbus(body);
    return Buffer.concat([
        Buffer.from([0x05, 0x64, body.length]),
        body,
        Buffer.from([crc & 0xFF, crc >> 8]),
    ]);
}

/** Transporte falso: responde de forma síncrona a cada escrita. */
class FakeTransport {
    constructor(responder) {
        this.responder = responder;
        this.queue = Buffer.alloc(0);
        this.sent = [];
        this.openCount = 0;
    }

    async open() {
        this.openCount += 1;
    }

    async close() {}

    clearInput() {
        this.queue = Buffer.alloc(0);
    }

    async write(data) {
        this.sent.push(Buffer.from(data));
        const response = this.responder(Buffer.from(data), this.sent.length);
        if (response) {
            this.queue = Buffer.concat([this.queue, response]);
        }
    }

    async readExact(size) {
        if (this.queue.length < size) {
            throw new BCM2TimeoutError(
                `timeout fake (faltam ${size - this.queue.length} bytes)`,
            );
        }
        const out = this.queue.subarray(0, size);
        this.queue = this.queue.subarray(size);
        return out;
    }
}

/* ---------------------------------------------------------------------- */
/* Protocolo                                                              */
/* ---------------------------------------------------------------------- */

test("CRC-16/MODBUS bate com os vetores dourados", () => {
    for (const vetor of VETORES.crc16) {
        const dados = Buffer.from(vetor.dados_hex, "hex");
        const esperado = Number.parseInt(vetor.esperado, 16);
        assert.equal(
            crc16Modbus(dados),
            esperado,
            `CRC de ${vetor.dados_hex || "<vazio>"}`,
        );
    }
});

test("encodeFrame bate com os quadros dourados", () => {
    for (const vetor of VETORES.quadros) {
        const quadro = encodeFrame(
            vetor.funcao,
            vetor.plc,
            vetor.addr,
            Buffer.from(vetor.extra_hex, "hex"),
            {
                addrSize: vetor.addr_size,
                includeAddr: vetor.include_addr,
                lengthOverride: vetor.length_override === null
                    ? undefined
                    : vetor.length_override,
            },
        );
        assert.equal(quadro.toString("hex").toUpperCase(), vetor.quadro_hex, vetor.nome);
    }
});

test("decodeFrame devolve funcao, PLC e dados dos vetores", () => {
    for (const vetor of VETORES.quadros) {
        const bruto = Buffer.from(vetor.quadro_hex, "hex");
        const { func, plcAddr, data } = decodeFrame(bruto);
        assert.equal(func, vetor.funcao, vetor.nome);
        assert.equal(plcAddr, vetor.plc, vetor.nome);
        const addr = Buffer.alloc(vetor.include_addr ? vetor.addr_size : 0);
        if (vetor.include_addr && vetor.addr_size === 2) {
            addr.writeUInt16LE(vetor.addr, 0);
        } else if (vetor.include_addr) {
            addr.writeUInt8(vetor.addr, 0);
        }
        const esperado = Buffer.concat([addr, Buffer.from(vetor.extra_hex, "hex")]);
        assert.equal(data.toString("hex").toUpperCase(), esperado.toString("hex").toUpperCase(), vetor.nome);
    }
});

test("SOE ida e volta bate com os vetores", () => {
    for (const vetor of VETORES.soe) {
        const data = new Date(vetor.iso);
        const { low, high } = encodeSoeTimeBase(data);
        assert.equal(low, vetor.low, vetor.iso);
        assert.equal(high, vetor.high, vetor.iso);
        assert.equal(decodeSoeTimeBase(low, high).toISOString(), vetor.iso);
    }
});

test("encodeFrame rejeita endereco/plc fora de faixa em vez de truncar", () => {
    assert.throws(() => encodeFrame(0x03, 1, -1), RangeError);
    assert.throws(() => encodeFrame(0x03, 1, 0x10000), RangeError);
    assert.throws(() => encodeFrame(0x01, 1, 0x100, Buffer.alloc(0), { addrSize: 1 }), RangeError);
    assert.throws(() => encodeFrame(0x03, 0, 0), RangeError);
    assert.throws(() => encodeFrame(0x03, 127, 0), RangeError);
});

/* ---------------------------------------------------------------------- */
/* Cliente                                                                */
/* ---------------------------------------------------------------------- */

test("readWord envia o quadro correto e devolve o valor", async () => {
    const transport = new FakeTransport(() => responseFrame(0x03, 1, [0x34, 0x12]));
    const client = new BCM2Client(transport);
    const valor = await client.readWord(1, 0x9528);
    assert.equal(valor, 0x1234);
    assert.equal(transport.sent.length, 1);
    assert.equal(transport.sent[0].toString("hex").toUpperCase(), "056404030128958FCF");
});

test("resposta real com flag 0x20 na funcao e aceita", async () => {
    const transport = new FakeTransport(() => responseFrame(0x23, 1, [0x2F, 0x00]));
    const client = new BCM2Client(transport);
    assert.equal(await client.readWord(1, 4722), 47);

    const blockTransport = new FakeTransport(
        () => responseFrame(0x25, 1, [0x2F, 0x00, 0x14, 0x00]),
    );
    const blockClient = new BCM2Client(blockTransport);
    assert.deepEqual(await blockClient.readRamWords(1, 4722, 2), [47, 20]);
});

test("resposta com outro PLC e retentada e falha no limite", async () => {
    const transport = new FakeTransport(() => responseFrame(0x03, 2, [0x00, 0x00]));
    const client = new BCM2Client(transport, { retries: 1 });
    await assert.rejects(
        client.readWord(1, 0x9528),
        (error) => error instanceof BCM2ResponseMismatchError,
    );
    assert.equal(transport.sent.length, 2, "deve tentar 2 vezes (1 + 1 retry)");
});

test("eco atrasado de outra requisicao nao e aceito como resposta", async () => {
    let chamada = 0;
    const transport = new FakeTransport(() => {
        chamada += 1;
        // Primeira resposta pertence ao CLP 3 (requisicao antiga); segunda e correta.
        return chamada === 1 ? responseFrame(0x03, 3, [0x11, 0x11]) : responseFrame(0x03, 1, [0x22, 0x22]);
    });
    const client = new BCM2Client(transport, { retries: 1 });
    assert.equal(await client.readWord(1, 0x9528), 0x2222);
    assert.equal(transport.sent.length, 2);
});

test("erro de CRC e retentado (ruido de linha)", async () => {
    let chamada = 0;
    const transport = new FakeTransport(() => {
        chamada += 1;
        const bom = responseFrame(0x03, 1, [0xF4, 0x01]);
        if (chamada === 1) {
            const ruim = Buffer.from(bom);
            ruim[ruim.length - 1] ^= 0xFF; // corrompe o CRC
            return ruim;
        }
        return bom;
    });
    const client = new BCM2Client(transport, { retries: 1 });
    assert.equal(await client.readWord(1, 0x9528), 500);
    assert.equal(transport.sent.length, 2);
});

test("timeout e retentado", async () => {
    let chamada = 0;
    const transport = new FakeTransport(() => {
        chamada += 1;
        return chamada === 1 ? null : responseFrame(0x03, 1, [0x0A, 0x00]);
    });
    const client = new BCM2Client(transport, { retries: 2 });
    assert.equal(await client.readWord(1, 0x9528), 10);
    assert.equal(transport.sent.length, 2);
});

test("dessincronizacao com 0x05 espurio e tolerada", async () => {
    const frame = responseFrame(0x03, 1, [0x2A, 0x00]);
    const transport = new FakeTransport(() => Buffer.concat([
        Buffer.from([0x00, 0x05, 0x11, 0x64, 0x00]), // lixo parcial (sem formar 0x05 0x64)
        frame,
    ]));
    const client = new BCM2Client(transport);
    assert.equal(await client.readWord(1, 0x9528), 42);
});

test("erro retornado pelo CLP (0x40) nao e retentado", async () => {
    const transport = new FakeTransport(() => responseFrame(0x43, 1, []));
    const client = new BCM2Client(transport, { retries: 3 });
    await assert.rejects(client.readWord(1, 0x9528));
    assert.equal(transport.sent.length, 1);
});

test("readRamWords usa bloco e nao trava no mutex", async () => {
    const transport = new FakeTransport(() => responseFrame(0x05, 1, [0x01, 0x00, 0x02, 0x00]));
    const client = new BCM2Client(transport);
    assert.deepEqual(await client.readRamWords(1, 0x9528, 2), [1, 2]);
});

test("chamadas concorrentes sao serializadas e recebem os proprios dados", async () => {
    const transport = new FakeTransport((frame) => {
        const addr = frame.readUInt16LE(5);
        const value = addr & 0xFF;
        return responseFrame(0x03, 1, [value, 0x00]);
    });
    const client = new BCM2Client(transport);
    const [a, b] = await Promise.all([
        client.readWord(1, 0x9528),
        client.readWord(1, 0x952A),
    ]);
    assert.equal(a, 0x28);
    assert.equal(b, 0x2A);
    assert.equal(transport.sent.length, 2);
});

test("escrita e negada por padrao", async () => {
    const transport = new FakeTransport(() => responseFrame(0x13, 1));
    const client = new BCM2Client(transport);
    await assert.rejects(
        client.writeWord(1, 0x9528, 10),
        (error) => error instanceof BCM2WriteDeniedError,
    );
    assert.equal(transport.sent.length, 0, "nada deve ser enviado");
});

test("faixa de escrita permitida e respeitada", async () => {
    const transport = new FakeTransport(() => responseFrame(0x13, 1));
    const client = new BCM2Client(transport, {
        writesAllowed: true,
        allowedAddressRanges: [[0x9000, 0x9FFF]],
    });
    await client.writeWord(1, 0x9528, 10);
    await assert.rejects(
        client.writeWord(1, 0x1000, 10),
        (error) => error instanceof BCM2WriteDeniedError,
    );
    assert.equal(transport.sent.length, 1);
});

test("writeWord envia o quadro dourado", async () => {
    const transport = new FakeTransport(() => responseFrame(0x13, 1, [0xF4, 0x01]));
    const client = new BCM2Client(transport, { writesAllowed: true });
    await client.writeWord(1, 0x9528, 500);
    assert.equal(transport.sent[0].toString("hex").toUpperCase(), "05640613012895F401A1F4");
});

test("contagem de bloco fora da faixa e rejeitada antes de enviar", async () => {
    const transport = new FakeTransport(() => responseFrame(0x05, 1));
    const client = new BCM2Client(transport);
    await assert.rejects(client.readRamBytes(1, 0x1000, 249), RangeError);
    assert.equal(transport.sent.length, 0);
});

test("SerialTransport converte paridade para o formato do serialport", () => {
    assert.equal(new SerialTransport("COM1", 9600, 8, "N", 1).parity, "none");
    assert.equal(new SerialTransport("COM1", 9600, 8, "E", 1).parity, "even");
    assert.equal(new SerialTransport("COM1", 9600, 8, "O", 1).parity, "odd");
    assert.throws(() => new SerialTransport("COM1", 9600, 8, "X", 1), RangeError);
});

test("UdpTransport resolve hostname e usa socket conectado", async () => {
    const { UdpTransport } = require("../bcm2_plc");
    const transport = new UdpTransport("localhost", 9, 0.5);
    await transport.open();
    assert.equal(transport._peerAddress, "127.0.0.1");
    await transport.close();
});

/* ---------------------------------------------------------------------- */
/* CLI                                                                    */
/* ---------------------------------------------------------------------- */

test("CLI rejeita endereco negativo/fora de 16 bits", () => {
    assert.throws(() => ler.parseArgs(["--addr", "-2"]), RangeError);
    assert.throws(() => ler.parseArgs(["--addr", "70000"]), RangeError);
    assert.throws(() => ler.parseArgs(["--addr", "0x10000"]), RangeError);
});

test("CLI rejeita porta/id/timeout/retries fora de faixa", () => {
    assert.throws(() => ler.parseArgs(["--port", "70000"]), RangeError);
    assert.throws(() => ler.parseArgs(["--id", "200"]), RangeError);
    assert.throws(() => ler.parseArgs(["--timeout", "0"]), RangeError);
    assert.throws(() => ler.parseArgs(["--retries", "99"]), RangeError);
    assert.throws(() => ler.parseArgs(["--dry-run"]), RangeError);
});

test("CLI valida quantidade por tipo", () => {
    assert.throws(
        () => ler.parseArgs(["--type", "words", "--addr", "0x9528", "--count", "125"]),
        RangeError,
    );
    assert.throws(
        () => ler.parseArgs(["--type", "port", "--addr", "0x100"]),
        RangeError,
    );
    assert.throws(
        () => ler.parseArgs(["--type", "words", "--addr", "0xFFFF", "--count", "2"]),
        RangeError,
    );
});

test("CLI rejeita valores fora da faixa em vez de truncar", () => {
    assert.throws(() => ler.validateValues("word", [70000]), RangeError);
    assert.throws(() => ler.validateValues("word", [-1]), RangeError);
    assert.throws(() => ler.validateValues("bytes", [256]), RangeError);
    assert.throws(() => ler.validateValues("eeprom", [1]), RangeError);
    ler.validateValues("word", [65535]);
});

test("CLI carrega tag e aplica politica de acesso/faixa", () => {
    const os = require("node:os");
    const file = path.join(os.tmpdir(), `tags-bcm2-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({
        tags: {
            setpoint: {
                type: "word",
                address: "0x9528",
                access: "rw",
                min: 0,
                max: 1000,
                plc_id: 1,
            },
            medida: { type: "words", address: "0x9600", count: 4, access: "r" },
        },
    }));
    try {
        const tags = ler.loadTagTable(file);

        const leitura = ler.parseArgs(["--tags", file, "--tag", "medida", "--json"]);
        ler.applyTag(leitura, tags);
        assert.equal(leitura.type, "words");
        assert.equal(leitura.addr, 0x9600);
        assert.equal(leitura.count, 4);

        const escrita = ler.parseArgs(["--tags", file, "--tag", "setpoint", "--write", "--json"]);
        ler.applyTag(escrita, tags);
        ler.enforceTagPolicy(escrita, [100]);
        assert.throws(() => ler.enforceTagPolicy(escrita, [2000]), BCM2WriteDeniedError);
        assert.throws(() => ler.enforceTagPolicy(escrita, [-1]), BCM2WriteDeniedError);

        const somenteLeitura = ler.parseArgs(["--tags", file, "--tag", "medida", "--write", "--json"]);
        ler.applyTag(somenteLeitura, tags);
        assert.throws(() => ler.enforceTagPolicy(somenteLeitura, [1]), BCM2WriteDeniedError);
    } finally {
        fs.unlinkSync(file);
    }
});

test("verifyWrite compara leitura de conferencia", async () => {
    const fake = { readWord: async () => 500 };
    const ok = await ler.verifyWrite(fake, 1, {
        type: "word",
        address: 0x9528,
        count: 1,
        values: [500],
    });
    assert.equal(ok.ok, true);

    const divergente = await ler.verifyWrite(
        { readWord: async () => 501 },
        1,
        { type: "word", address: 0x9528, count: 1, values: [500] },
    );
    assert.equal(divergente.ok, false);
});

test("envelope usa UTC, schema_version e redige IP quando pedido", () => {
    const normal = ler.parseArgs(["--json"]);
    const envelope = ler.buildEnvelope(normal, true, []);
    assert.equal(envelope.schema_version, 1);
    assert.match(envelope.timestamp, /Z$/);
    assert.equal(envelope.ip, "10.128.19.233");

    const redigido = ler.parseArgs(["--json", "--redact"]);
    const oculto = ler.buildEnvelope(redigido, true, []);
    assert.equal(oculto.ip, null);
    assert.equal(oculto.port, null);
});
