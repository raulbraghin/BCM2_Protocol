"use strict";

/**
 * Cliente de comunicação BCM2 Mestre-Escravo para CLPs da marca BCM.
 *
 * Versão corrigida (ver ../../README.md para o changelog completo).
 *
 * Formato do quadro no fio:
 *   [0x05, 0x64, LEN, FUNC, PLC_ADDR, ...DATA..., CRC_LSB, CRC_MSB]
 *
 * Correções relevantes em relação à versão original:
 *  - Resposta é correlacionada com a requisição (FUNC e PLC_ADDR).
 *  - Retentativa em timeout e em erro de CRC (ruído de linha).
 *  - Ressincronização tolerante (não aborta em um 0x05 espúrio).
 *  - Fila FIFO de leituras + mutex, permitindo chamadas concorrentes seguras.
 *  - Limite de buffer de recepção (proteção contra flood).
 *  - Timeout de conexão TCP.
 *  - UDP "conectado" (descarta datagramas de outras origens).
 *  - Escrita desabilitada por padrão, com faixa de endereços opcional.
 *  - Validação estrita de endereços/tamanhos (sem truncamento silencioso).
 *  - Mapeamento correto de paridade no serialport v12.
 */

const net = require("net");
const dgram = require("dgram");
const dns = require("dns");

const SOE_EPOCH_MS = Date.UTC(1998, 0, 1);
const PLC_ADDR_MIN = 1;
const PLC_ADDR_MAX = 126;
const MAX_PAYLOAD_BYTES = 255;
const MAX_BLOCK_BYTES = 248;
const MAX_BLOCK_WORDS = 124;
const MAX_RX_BUFFER_BYTES = 64 * 1024;
const DEFAULT_MAX_SYNC_BYTES = 64;

const BCM2Function = Object.freeze({
    READ_PORT: 0x01,
    READ_CHAR: 0x02,
    READ_WORD: 0x03,
    READ_RAM_BLOCK: 0x05,
    READ_EEPROM_BLOCK: 0x06,
    READ_ISI_BLOCK: 0x07,
    WRITE_PORT: 0x11,
    WRITE_CHAR: 0x12,
    WRITE_WORD: 0x13,
    WRITE_RAM_BLOCK: 0x15,
    WRITE_EEPROM_BLOCK: 0x16,
    WRITE_ISI_BLOCK: 0x17,
    SYNC_CLOCK: 0x1C,
});

class BCM2Error extends Error {
    constructor(message) {
        super(message);
        this.name = "BCM2Error";
    }
}

class BCM2TimeoutError extends BCM2Error {
    constructor(message) {
        super(message);
        this.name = "BCM2TimeoutError";
    }
}

class BCM2CrcError extends BCM2Error {
    constructor(message) {
        super(message);
        this.name = "BCM2CrcError";
    }
}

class BCM2ProtocolError extends BCM2Error {
    constructor(message, statusCode = null) {
        super(message);
        this.name = "BCM2ProtocolError";
        this.statusCode = statusCode;
    }
}

/** Resposta recebida não corresponde à requisição (eco atrasado, outro PLC, etc.). */
class BCM2ResponseMismatchError extends BCM2ProtocolError {
    constructor(message) {
        super(message);
        this.name = "BCM2ResponseMismatchError";
    }
}

/** Escrita recusada pela política local (padrão: escrita desabilitada). */
class BCM2WriteDeniedError extends BCM2Error {
    constructor(message) {
        super(message);
        this.name = "BCM2WriteDeniedError";
    }
}

function assertInteger(value, label, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(`${label} inválido: ${value} (esperado ${min}..${max})`);
    }
}

function toHex(buffer) {
    return Buffer.from(buffer).toString("hex").replace(/(.{2})/g, "$1 ").trim();
}

function normalizeBuffer(value, label) {
    if (Buffer.isBuffer(value)) {
        return value;
    }
    if (value instanceof Uint8Array) {
        return Buffer.from(value);
    }
    throw new TypeError(`${label} deve ser Buffer ou Uint8Array`);
}

function crc16Modbus(data) {
    let crc = 0xFFFF;
    const buffer = Buffer.from(data);
    for (let index = 0; index < buffer.length; index += 1) {
        crc ^= buffer[index];
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xA001 : crc >>> 1;
        }
    }
    return crc & 0xFFFF;
}

function encodeFrame(
    func,
    plcAddr,
    addr = 0,
    extraData = Buffer.alloc(0),
    options = {},
) {
    assertInteger(func, "Função", 0, 0xFF);
    assertInteger(plcAddr, "Endereço de CLP", PLC_ADDR_MIN, PLC_ADDR_MAX);

    const includeAddr = options.includeAddr !== false;
    const addrSize = options.addrSize ?? 2;
    if (addrSize !== 1 && addrSize !== 2) {
        throw new RangeError(`addrSize inválido: ${addrSize} (esperado 1 ou 2)`);
    }
    const extra = normalizeBuffer(extraData, "extraData");
    if (extra.length > MAX_BLOCK_BYTES) {
        throw new RangeError(
            `Bloco de dados excede ${MAX_BLOCK_BYTES} bytes (recebido ${extra.length})`,
        );
    }

    let payload = Buffer.from([func & 0xFF, plcAddr & 0xFF]);
    if (includeAddr) {
        assertInteger(addr, "Endereço", 0, addrSize === 1 ? 0xFF : 0xFFFF);
        const address = Buffer.alloc(addrSize);
        if (addrSize === 1) {
            address.writeUInt8(addr, 0);
        } else {
            address.writeUInt16LE(addr, 0);
        }
        payload = Buffer.concat([payload, address]);
    }
    payload = Buffer.concat([payload, extra]);

    if (payload.length > MAX_PAYLOAD_BYTES) {
        throw new RangeError(
            `Payload de ${payload.length} bytes excede o máximo de ${MAX_PAYLOAD_BYTES}`,
        );
    }

    let length = payload.length;
    if (options.lengthOverride !== undefined) {
        assertInteger(options.lengthOverride, "lengthOverride", 0, 0xFF);
        length = options.lengthOverride;
    }

    const crc = crc16Modbus(payload);
    const crcBuffer = Buffer.alloc(2);
    crcBuffer.writeUInt16LE(crc, 0);
    return Buffer.concat([
        Buffer.from([0x05, 0x64, length]),
        payload,
        crcBuffer,
    ]);
}

function decodeFrame(frame) {
    if (!Buffer.isBuffer(frame)) {
        throw new TypeError("frame deve ser Buffer");
    }
    if (frame.length < 7) {
        throw new BCM2ProtocolError(`Quadro muito curto (${frame.length} bytes)`);
    }
    if (frame[0] !== 0x05 || frame[1] !== 0x64) {
        throw new BCM2ProtocolError(`Cabeçalho inválido: ${toHex(frame.subarray(0, 2))}`);
    }

    const expectedCrc = frame.readUInt16LE(frame.length - 2);
    const body = frame.subarray(3, frame.length - 2);
    const computedCrc = crc16Modbus(body);
    if (expectedCrc !== computedCrc) {
        throw new BCM2CrcError(
            `CRC inválido: recebido 0x${expectedCrc.toString(16).toUpperCase().padStart(4, "0")}, `
            + `esperado 0x${computedCrc.toString(16).toUpperCase().padStart(4, "0")}`,
        );
    }

    const rawFunc = body[0];
    const plcAddr = body[1];
    if ((rawFunc & 0x40) !== 0) {
        throw new BCM2ProtocolError(
            `CLP ${plcAddr} retornou erro na função 0x${rawFunc.toString(16).toUpperCase().padStart(2, "0")}`,
            rawFunc,
        );
    }
    // Nas respostas reais o CLP seta o bit 0x20 no código da função
    // (ex.: requisição 0x05 -> resposta 0x25). Retira o flag para comparar
    // com a função canônica; o eco sem o bit também continua aceito.
    const func = rawFunc & 0xDF;
    return { func, plcAddr, data: body.subarray(2) };
}

/* ---------------------------------------------------------------------- */
/* Transportes                                                            */
/* ---------------------------------------------------------------------- */

class BufferedTransport {
    constructor(timeout) {
        if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
            throw new RangeError(`timeout inválido: ${timeout}`);
        }
        this.timeout = timeout;
        this.maxBufferBytes = MAX_RX_BUFFER_BYTES;
        this._buffer = Buffer.alloc(0);
        this._waiters = [];
        this._socket = null;
    }

    _onData(chunk) {
        if (!chunk || chunk.length === 0) {
            return;
        }
        this._buffer = Buffer.concat([this._buffer, chunk]);
        if (this._buffer.length > this.maxBufferBytes) {
            this._buffer = Buffer.alloc(0);
            this._rejectWaiters(new BCM2ProtocolError(
                `Buffer de recepção excedeu ${this.maxBufferBytes} bytes`,
            ));
            return;
        }
        this._flushWaiters();
    }

    /** Atende waiters em ordem de chegada (FIFO). */
    _flushWaiters() {
        while (this._waiters.length > 0) {
            const waiter = this._waiters[0];
            if (this._buffer.length < waiter.size) {
                return;
            }
            this._waiters.shift();
            clearTimeout(waiter.timer);
            const result = this._buffer.subarray(0, waiter.size);
            this._buffer = this._buffer.subarray(waiter.size);
            waiter.resolve(result);
        }
    }

    readExact(size) {
        if (!Number.isInteger(size) || size < 0) {
            throw new RangeError("Tamanho inválido");
        }
        if (size === 0) {
            return Promise.resolve(Buffer.alloc(0));
        }
        if (this._buffer.length >= size) {
            const result = this._buffer.subarray(0, size);
            this._buffer = this._buffer.subarray(size);
            return Promise.resolve(result);
        }

        return new Promise((resolve, reject) => {
            const waiter = {
                size,
                resolve,
                reject,
                timer: null,
            };
            waiter.timer = setTimeout(() => {
                const index = this._waiters.indexOf(waiter);
                if (index >= 0) {
                    this._waiters.splice(index, 1);
                }
                reject(new BCM2TimeoutError(
                    `Timeout aguardando ${size} bytes (recebidos ${this._buffer.length})`,
                ));
            }, this.timeout * 1000);
            this._waiters.push(waiter);
        });
    }

    _rejectWaiters(error) {
        for (const waiter of this._waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(error);
        }
        this._waiters = [];
    }
}

class TcpTransport extends BufferedTransport {
    constructor(host, port = 502, timeout = 1.0) {
        super(timeout);
        if (typeof host !== "string" || host.trim() === "") {
            throw new RangeError(`host inválido: ${host}`);
        }
        assertInteger(port, "porta TCP", 1, 65535);
        this.host = host;
        this.port = port;
    }

    async open() {
        if (this._socket) {
            return;
        }
        await new Promise((resolve, reject) => {
            const socket = net.createConnection({
                host: this.host,
                port: this.port,
            });
            let connected = false;

            // Timeout também na fase de conexão (o original podia travar ~21s).
            socket.setTimeout(Math.max(1, Math.ceil(this.timeout * 1000)));

            const onError = (error) => {
                socket.destroy();
                reject(error);
            };
            const onTimeout = () => {
                if (!connected) {
                    socket.destroy();
                    reject(new BCM2TimeoutError(
                        `Timeout ao conectar em ${this.host}:${this.port}`,
                    ));
                }
            };

            socket.once("error", onError);
            socket.once("timeout", onTimeout);
            socket.once("connect", () => {
                connected = true;
                socket.removeListener("error", onError);
                socket.removeListener("timeout", onTimeout);
                socket.setTimeout(0); // os timers por leitura controlam o timeout
                socket.on("error", (error) => this._rejectWaiters(error));
                socket.on("data", (chunk) => this._onData(chunk));
                socket.on("close", () => {
                    this._socket = null;
                    this._rejectWaiters(new BCM2Error(
                        "Conexão TCP encerrada pelo equipamento remoto",
                    ));
                });
                this._socket = socket;
                resolve();
            });
        });
    }

    async close() {
        if (!this._socket) {
            return;
        }
        const socket = this._socket;
        this._socket = null;
        socket.destroy();
        this._buffer = Buffer.alloc(0);
        this._rejectWaiters(new BCM2Error("Transporte TCP fechado"));
    }

    clearInput() {
        this._buffer = Buffer.alloc(0);
        if (!this._socket) {
            return;
        }
        this._socket.pause();
        while (this._socket.read() !== null) {
            // Descarta dados já recebidos no buffer interno do socket.
        }
        this._socket.resume();
    }

    async write(data) {
        if (!this._socket) {
            throw new BCM2Error("Socket TCP não está conectado");
        }
        const payload = normalizeBuffer(data, "data");
        await new Promise((resolve, reject) => {
            this._socket.write(payload, (error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            });
        });
    }
}

class UdpTransport extends BufferedTransport {
    constructor(host, port = 502, timeout = 1.0) {
        super(timeout);
        if (typeof host !== "string" || host.trim() === "") {
            throw new RangeError(`host inválido: ${host}`);
        }
        assertInteger(port, "porta UDP", 1, 65535);
        this.host = host;
        this.port = port;
        this._peerAddress = null;
    }

    async open() {
        if (this._socket) {
            return;
        }
        // Resolve o peer uma vez, para comparar com rinfo.address (que é IP).
        if (!this._peerAddress) {
            const resolvido = await dns.promises.lookup(this.host, { family: 4 });
            this._peerAddress = resolvido.address;
        }
        await new Promise((resolve, reject) => {
            const socket = dgram.createSocket("udp4");
            const onError = (error) => {
                try {
                    socket.close();
                } catch {
                    // socket já fechado
                }
                reject(error);
            };
            socket.once("error", onError);
            socket.on("message", (chunk, rinfo) => {
                // Defesa extra: mesmo com socket conectado, só aceita o peer.
                if (rinfo && rinfo.address && rinfo.address !== this._peerAddress) {
                    return;
                }
                this._onData(chunk);
            });
            socket.bind(0, () => {
                try {
                    // UDP "conectado": o SO/Node descarta datagramas de outras origens.
                    socket.connect(this.port, this._peerAddress, () => {
                        socket.removeListener("error", onError);
                        socket.on("error", (error) => this._rejectWaiters(error));
                        this._socket = socket;
                        resolve();
                    });
                } catch (error) {
                    onError(error);
                }
            });
        });
    }

    async close() {
        if (!this._socket) {
            return;
        }
        const socket = this._socket;
        this._socket = null;
        socket.close();
        this._buffer = Buffer.alloc(0);
        this._rejectWaiters(new BCM2Error("Transporte UDP fechado"));
    }

    clearInput() {
        this._buffer = Buffer.alloc(0);
    }

    async write(data) {
        if (!this._socket) {
            throw new BCM2Error("Socket UDP não está aberto");
        }
        const payload = normalizeBuffer(data, "data");
        this._buffer = Buffer.alloc(0);
        await new Promise((resolve, reject) => {
            this._socket.send(payload, (error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            });
        });
    }
}

const PARITY_MAP = Object.freeze({
    N: "none",
    NONE: "none",
    E: "even",
    EVEN: "even",
    O: "odd",
    ODD: "odd",
    M: "mark",
    MARK: "mark",
    S: "space",
    SPACE: "space",
});

class SerialTransport extends BufferedTransport {
    constructor(
        port,
        baudrate = 9600,
        bytesize = 8,
        parity = "N",
        stopbits = 1,
        timeout = 1.0,
        suppressEcho = false,
    ) {
        super(timeout);
        if (typeof port !== "string" || port.trim() === "") {
            throw new RangeError(`Porta serial inválida: ${port}`);
        }
        assertInteger(baudrate, "baudrate", 300, 4000000);
        assertInteger(bytesize, "bytesize", 5, 8);
        const parityName = PARITY_MAP[String(parity).toUpperCase()];
        if (!parityName) {
            throw new RangeError(`Paridade inválida: ${parity} (use N, E, O, M ou S)`);
        }
        if (![1, 1.5, 2].includes(Number(stopbits))) {
            throw new RangeError(`stopbits inválido: ${stopbits} (use 1, 1.5 ou 2)`);
        }
        this.portName = port;
        this.baudrate = baudrate;
        this.bytesize = bytesize;
        /** Já convertido para o formato aceito pelo serialport v12. */
        this.parity = parityName;
        this.stopbits = Number(stopbits);
        this.suppressEcho = suppressEcho === true;
    }

    async open() {
        if (this._socket) {
            return;
        }
        let SerialPort;
        try {
            ({ SerialPort } = require("serialport"));
        } catch {
            throw new BCM2Error(
                "Dependência opcional 'serialport' não encontrada. Execute: npm install",
            );
        }
        await new Promise((resolve, reject) => {
            let serial;
            try {
                serial = new SerialPort({
                    path: this.portName,
                    baudRate: this.baudrate,
                    dataBits: this.bytesize,
                    parity: this.parity,
                    stopBits: this.stopbits,
                    autoOpen: false,
                });
            } catch (error) {
                reject(error);
                return;
            }
            const onError = (error) => {
                reject(error);
            };
            serial.once("error", onError);
            serial.open((openError) => {
                if (openError) {
                    reject(openError);
                    return;
                }
                serial.removeListener("error", onError);
                serial.on("error", (error) => this._rejectWaiters(error));
                serial.on("data", (chunk) => this._onData(chunk));
                serial.on("close", () => {
                    this._socket = null;
                    this._rejectWaiters(new BCM2Error("Porta serial fechada"));
                });
                this._socket = serial;
                resolve();
            });
        });
    }

    async close() {
        if (!this._socket) {
            return;
        }
        const serial = this._socket;
        this._socket = null;
        await new Promise((resolve, reject) => {
            serial.close((error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            });
        });
        this._buffer = Buffer.alloc(0);
    }

    clearInput() {
        this._buffer = Buffer.alloc(0);
    }

    async write(data) {
        if (!this._socket) {
            throw new BCM2Error("Porta serial não está aberta");
        }
        const payload = normalizeBuffer(data, "data");
        await new Promise((resolve, reject) => {
            this._socket.write(payload, (error) => {
                if (error) {
                    reject(error);
                    return;
                }
                this._socket.drain((drainError) => {
                    if (drainError) {
                        reject(drainError);
                    } else {
                        resolve();
                    }
                });
            });
        });
        if (this.suppressEcho) {
            const echo = await this.readExact(payload.length);
            if (!echo.equals(payload)) {
                throw new BCM2ProtocolError("Eco serial divergente dos bytes enviados");
            }
        }
    }
}

/* ---------------------------------------------------------------------- */
/* Cliente                                                                */
/* ---------------------------------------------------------------------- */

function normalizeRanges(ranges) {
    if (ranges === undefined || ranges === null) {
        return null;
    }
    if (!Array.isArray(ranges)) {
        throw new TypeError("allowedAddressRanges deve ser uma lista de pares [inicio, fim]");
    }
    return ranges.map((range) => {
        if (!Array.isArray(range) || range.length !== 2) {
            throw new TypeError("Cada faixa deve ser [inicio, fim]");
        }
        const [start, end] = range;
        assertInteger(start, "início da faixa", 0, 0xFFFF);
        assertInteger(end, "fim da faixa", 0, 0xFFFF);
        if (end < start) {
            throw new RangeError(`Faixa inválida: ${start}..${end}`);
        }
        return [start, end];
    });
}

class BCM2Client {
    constructor(transport, options = {}) {
        if (!transport || typeof transport.readExact !== "function") {
            throw new TypeError("transport inválido");
        }
        this.transport = transport;
        this.retries = options.retries ?? 2;
        assertInteger(this.retries, "retries", 0, 10);
        this.retryOnCrc = options.retryOnCrc !== false;
        this.strictCharReadLength = options.strictCharReadLength === true;
        this.debug = options.debug === true;
        /** Escrita é desabilitada por padrão: quem escreve precisa optar explicitamente. */
        this.writesAllowed = options.writesAllowed === true;
        /** Lista opcional de faixas [inicio, fim] permitidas para escrita. */
        this.allowedAddressRanges = normalizeRanges(options.allowedAddressRanges);
        this.maxSyncBytes = options.maxSyncBytes ?? DEFAULT_MAX_SYNC_BYTES;
        assertInteger(this.maxSyncBytes, "maxSyncBytes", 2, 4096);
        this._lock = Promise.resolve();
    }

    async open() {
        await this.transport.open();
    }

    async close() {
        await this.transport.close();
    }

    /** Serializa o acesso ao meio físico (uma requisição por vez). */
    _withLock(task) {
        const run = this._lock.then(task, task);
        this._lock = run.then(() => undefined, () => undefined);
        return run;
    }

    _assertWriteAllowed(addr, length) {
        if (!this.writesAllowed) {
            throw new BCM2WriteDeniedError(
                "Escrita desabilitada. Construa o cliente com { writesAllowed: true } "
                + "e, de preferência, informe allowedAddressRanges.",
            );
        }
        if (this.allowedAddressRanges) {
            const last = addr + length - 1;
            const allowed = this.allowedAddressRanges.some(
                ([start, end]) => addr >= start && last <= end,
            );
            if (!allowed) {
                throw new BCM2WriteDeniedError(
                    `Endereço 0x${addr.toString(16).toUpperCase()}..0x${last.toString(16).toUpperCase()} `
                    + "fora das faixas de escrita permitidas",
                );
            }
        }
    }

    /**
     * Lê até encontrar o cabeçalho 0x05 0x64.
     * Diferente do original, um 0x05 seguido de outro byte não aborta a leitura.
     */
    async _receiveFrame() {
        let sawStart = false;
        for (let scanned = 0; scanned < this.maxSyncBytes; scanned += 1) {
            const byte = (await this.transport.readExact(1))[0];
            if (byte === 0x05) {
                sawStart = true;
                continue;
            }
            if (sawStart && byte === 0x64) {
                const length = (await this.transport.readExact(1))[0];
                const rest = await this.transport.readExact(length + 2);
                const raw = Buffer.concat([Buffer.from([0x05, 0x64, length]), rest]);
                if (this.debug) {
                    console.error(`[RX] ${toHex(raw)}`);
                }
                return decodeFrame(raw);
            }
            sawStart = false;
        }
        throw new BCM2ProtocolError(
            "Cabeçalho 0x05 0x64 não encontrado dentro do limite de bytes",
        );
    }

    async _transceive(frame, expected) {
        let lastError = null;
        for (let attempt = 0; attempt <= this.retries; attempt += 1) {
            try {
                this.transport.clearInput();
                if (this.debug) {
                    console.error(`[TX] ${toHex(frame)}`);
                }
                await this.transport.write(frame);
                const response = await this._receiveFrame();

                if (expected) {
                    if (response.func !== (expected.func & 0xFF)) {
                        throw new BCM2ResponseMismatchError(
                            `Função inesperada na resposta: 0x${response.func.toString(16).toUpperCase().padStart(2, "0")} `
                            + `(esperado 0x${(expected.func & 0xFF).toString(16).toUpperCase().padStart(2, "0")})`,
                        );
                    }
                    if (response.plcAddr !== expected.plcAddr) {
                        throw new BCM2ResponseMismatchError(
                            `Resposta do CLP ${response.plcAddr} `
                            + `(esperado CLP ${expected.plcAddr})`,
                        );
                    }
                }
                return response;
            } catch (error) {
                lastError = error;
                const retryable = error instanceof BCM2TimeoutError
                    || (this.retryOnCrc && error instanceof BCM2CrcError)
                    || error instanceof BCM2ResponseMismatchError;
                if (!retryable || attempt >= this.retries) {
                    throw error;
                }
                if (this.debug) {
                    console.error(
                        `[RETRY ${attempt + 1}/${this.retries}] ${error.message}`,
                    );
                }
            }
        }
        throw lastError;
    }

    /**
     * Envia um quadro e devolve a resposta validada.
     * @param {Buffer} frame
     * @param {{func: number, plcAddr: number}} [expected]
     */
    async transceive(frame, expected = null) {
        return this._withLock(() => this._transceive(frame, expected));
    }

    /* ----------------------------- unlocked ----------------------------- */

    async _readPortUnlocked(plcAddr, portAddr) {
        const frame = encodeFrame(
            BCM2Function.READ_PORT,
            plcAddr,
            portAddr,
            Buffer.alloc(0),
            { addrSize: 1 },
        );
        const response = await this._transceive(frame, {
            func: BCM2Function.READ_PORT,
            plcAddr,
        });
        if (response.data.length < 1) {
            throw new BCM2ProtocolError("Resposta curta para read_port");
        }
        return response.data[0];
    }

    async _writePortUnlocked(plcAddr, portAddr, value) {
        assertInteger(value, "valor da porta", 0, 0xFF);
        this._assertWriteAllowed(portAddr, 1);
        const frame = encodeFrame(
            BCM2Function.WRITE_PORT,
            plcAddr,
            portAddr,
            Buffer.from([value]),
            { addrSize: 1 },
        );
        await this._transceive(frame, { func: BCM2Function.WRITE_PORT, plcAddr });
    }

    async _readCharUnlocked(plcAddr, addr) {
        const frame = encodeFrame(
            BCM2Function.READ_CHAR,
            plcAddr,
            addr,
            Buffer.alloc(0),
            {
                addrSize: 2,
                lengthOverride: this.strictCharReadLength ? undefined : 3,
            },
        );
        const response = await this._transceive(frame, {
            func: BCM2Function.READ_CHAR,
            plcAddr,
        });
        if (response.data.length < 1) {
            throw new BCM2ProtocolError("Resposta curta para read_char");
        }
        return response.data[0];
    }

    async _writeCharUnlocked(plcAddr, addr, value) {
        assertInteger(value, "valor char", 0, 0xFF);
        this._assertWriteAllowed(addr, 1);
        const frame = encodeFrame(
            BCM2Function.WRITE_CHAR,
            plcAddr,
            addr,
            Buffer.from([value]),
            { addrSize: 2 },
        );
        await this._transceive(frame, { func: BCM2Function.WRITE_CHAR, plcAddr });
    }

    async _readWordUnlocked(plcAddr, addr) {
        const frame = encodeFrame(
            BCM2Function.READ_WORD,
            plcAddr,
            addr,
            Buffer.alloc(0),
            { addrSize: 2 },
        );
        const response = await this._transceive(frame, {
            func: BCM2Function.READ_WORD,
            plcAddr,
        });
        if (response.data.length < 2) {
            throw new BCM2ProtocolError("Resposta curta para read_word");
        }
        return response.data.readUInt16LE(0);
    }

    async _writeWordUnlocked(plcAddr, addr, value) {
        assertInteger(value, "valor word", 0, 0xFFFF);
        this._assertWriteAllowed(addr, 2);
        const data = Buffer.alloc(2);
        data.writeUInt16LE(value, 0);
        const frame = encodeFrame(
            BCM2Function.WRITE_WORD,
            plcAddr,
            addr,
            data,
            { addrSize: 2 },
        );
        await this._transceive(frame, { func: BCM2Function.WRITE_WORD, plcAddr });
    }

    async _syncClockUnlocked(plcAddr, when = new Date()) {
        if (!(when instanceof Date) || Number.isNaN(when.getTime())) {
            throw new TypeError("when deve ser um Date válido");
        }
        const payload = Buffer.from([
            when.getFullYear() % 100,
            when.getMonth() + 1,
            when.getDate(),
            when.getHours(),
            when.getMinutes(),
            when.getSeconds(),
            when.getDay(),
        ]);
        const frame = encodeFrame(
            BCM2Function.SYNC_CLOCK,
            plcAddr,
            0,
            payload,
            { includeAddr: false },
        );
        await this._transceive(frame, { func: BCM2Function.SYNC_CLOCK, plcAddr });
    }

    async _readBytesUnlocked(func, plcAddr, addr, count) {
        assertInteger(count, "count", 1, MAX_BLOCK_BYTES);
        const frame = encodeFrame(func, plcAddr, addr, Buffer.from([count]), {
            addrSize: 2,
        });
        const response = await this._transceive(frame, { func, plcAddr });
        if (response.data.length < count) {
            throw new BCM2ProtocolError(
                `Bloco incompleto: esperados ${count} bytes, recebidos ${response.data.length}`,
            );
        }
        return response.data.subarray(0, count);
    }

    async _writeBytesUnlocked(func, plcAddr, addr, values) {
        if (!Buffer.isBuffer(values) && !(values instanceof Uint8Array)) {
            throw new TypeError("values deve ser Buffer ou Uint8Array");
        }
        const raw = Buffer.from(values);
        assertInteger(raw.length, "tamanho do bloco", 1, MAX_BLOCK_BYTES);
        this._assertWriteAllowed(addr, raw.length);
        const frame = encodeFrame(func, plcAddr, addr, raw, { addrSize: 2 });
        await this._transceive(frame, { func, plcAddr });
    }

    /* ------------------------------ público ----------------------------- */

    async readPort(plcAddr, portAddr) {
        return this._withLock(() => this._readPortUnlocked(plcAddr, portAddr));
    }

    async writePort(plcAddr, portAddr, value) {
        return this._withLock(() => this._writePortUnlocked(plcAddr, portAddr, value));
    }

    async readChar(plcAddr, addr) {
        return this._withLock(() => this._readCharUnlocked(plcAddr, addr));
    }

    async writeChar(plcAddr, addr, value) {
        return this._withLock(() => this._writeCharUnlocked(plcAddr, addr, value));
    }

    async readWord(plcAddr, addr) {
        return this._withLock(() => this._readWordUnlocked(plcAddr, addr));
    }

    async writeWord(plcAddr, addr, value) {
        return this._withLock(() => this._writeWordUnlocked(plcAddr, addr, value));
    }

    async syncClock(plcAddr, when = new Date()) {
        return this._withLock(() => this._syncClockUnlocked(plcAddr, when));
    }

    async readRamBytes(plcAddr, addr, count) {
        return this._withLock(
            () => this._readBytesUnlocked(
                BCM2Function.READ_RAM_BLOCK,
                plcAddr,
                addr,
                count,
            ),
        );
    }

    async writeRamBytes(plcAddr, addr, values) {
        return this._withLock(
            () => this._writeBytesUnlocked(
                BCM2Function.WRITE_RAM_BLOCK,
                plcAddr,
                addr,
                values,
            ),
        );
    }

    async readEepromBytes(plcAddr, addr, count) {
        return this._withLock(
            () => this._readBytesUnlocked(
                BCM2Function.READ_EEPROM_BLOCK,
                plcAddr,
                addr,
                count,
            ),
        );
    }

    async readIsiBytes(plcAddr, addr, count) {
        return this._withLock(
            () => this._readBytesUnlocked(
                BCM2Function.READ_ISI_BLOCK,
                plcAddr,
                addr,
                count,
            ),
        );
    }

    async writeIsiBytes(plcAddr, addr, values) {
        return this._withLock(
            () => this._writeBytesUnlocked(
                BCM2Function.WRITE_ISI_BLOCK,
                plcAddr,
                addr,
                values,
            ),
        );
    }

    async readRamWords(plcAddr, addr, count) {
        return this._withLock(async () => {
            assertInteger(count, "count (words)", 1, MAX_BLOCK_WORDS);
            const raw = await this._readBytesUnlocked(
                BCM2Function.READ_RAM_BLOCK,
                plcAddr,
                addr,
                count * 2,
            );
            const values = [];
            for (let index = 0; index < count; index += 1) {
                values.push(raw.readUInt16LE(index * 2));
            }
            return values;
        });
    }

    async writeRamWords(plcAddr, addr, values) {
        return this._withLock(async () => {
            if (!Array.isArray(values)) {
                throw new TypeError("values deve ser uma lista de Words");
            }
            assertInteger(values.length, "count (words)", 1, MAX_BLOCK_WORDS);
            const raw = Buffer.alloc(values.length * 2);
            values.forEach((value, index) => {
                assertInteger(value, `valor[${index}]`, 0, 0xFFFF);
                raw.writeUInt16LE(value, index * 2);
            });
            this._assertWriteAllowed(addr, raw.length);
            await this._writeBytesUnlocked(
                BCM2Function.WRITE_RAM_BLOCK,
                plcAddr,
                addr,
                raw,
            );
        });
    }

    async readDigitalEvents(plcAddr, writePtrAddr, readPtrAddr, clearStack = true) {
        return this._withLock(async () => {
            if (clearStack) {
                this._assertWriteAllowed(writePtrAddr, 2);
            }
            const writePtr = await this._readWordUnlocked(plcAddr, writePtrAddr);
            const readPtr = await this._readWordUnlocked(plcAddr, readPtrAddr);
            if (writePtr <= readPtr) {
                return [];
            }

            const byteLen = writePtr - readPtr;
            if (byteLen % 6 !== 0) {
                throw new BCM2ProtocolError(
                    `Tamanho da pilha de eventos (${byteLen}) não é múltiplo de 6 bytes`,
                );
            }

            const events = [];
            let offset = 0;
            while (offset < byteLen) {
                // 246 é múltiplo de 6 e <= 248.
                const chunkLen = Math.min(246, byteLen - offset);
                const raw = await this._readBytesUnlocked(
                    BCM2Function.READ_RAM_BLOCK,
                    plcAddr,
                    readPtr + offset,
                    chunkLen,
                );
                if (raw.length % 6 !== 0) {
                    throw new BCM2ProtocolError(
                        `Bloco de eventos com tamanho inválido (${raw.length})`,
                    );
                }
                for (let index = 0; index < raw.length; index += 6) {
                    events.push({
                        inputNumber: raw[index] | (raw[index + 1] << 8),
                        status: raw[index + 2],
                        milliseconds: (raw[index + 3] << 8) | raw[index + 4],
                        minutes: raw[index + 5] & 0x7F,
                    });
                }
                offset += chunkLen;
            }

            if (clearStack) {
                await this._writeWordUnlocked(plcAddr, writePtrAddr, readPtr);
            }
            return events;
        });
    }
}

function decodeSoeTimeBase(low, high) {
    assertInteger(low, "low", 0, 0xFFFF);
    assertInteger(high, "high", 0, 0x3FFF);
    const seconds = ((high & 0x3FFF) << 16) | (low & 0xFFFF);
    return new Date(SOE_EPOCH_MS + seconds * 1000);
}

function encodeSoeTimeBase(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        throw new TypeError("date deve ser um Date válido");
    }
    const seconds = Math.trunc((date.getTime() - SOE_EPOCH_MS) / 1000) & 0x3FFFFFFF;
    return {
        low: seconds & 0xFFFF,
        high: (seconds >>> 16) & 0x3FFF,
    };
}

module.exports = {
    BCM2Function,
    BCM2Error,
    BCM2TimeoutError,
    BCM2CrcError,
    BCM2ProtocolError,
    BCM2ResponseMismatchError,
    BCM2WriteDeniedError,
    TcpTransport,
    UdpTransport,
    SerialTransport,
    BCM2Client,
    crc16Modbus,
    encodeFrame,
    decodeFrame,
    decodeSoeTimeBase,
    encodeSoeTimeBase,
    MAX_BLOCK_BYTES,
    MAX_BLOCK_WORDS,
};
