"use strict";

const net = require("net");
const dgram = require("dgram");

const SOE_EPOCH_MS = Date.UTC(1998, 0, 1);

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

function crc16Modbus(data) {
    let crc = 0xFFFF;
    for (const byte of data) {
        crc ^= byte;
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
    if (!Number.isInteger(plcAddr) || plcAddr < 1 || plcAddr > 126) {
        throw new RangeError(`Endereço de CLP inválido: ${plcAddr} (esperado 1..126)`);
    }

    const includeAddr = options.includeAddr !== false;
    const addrSize = options.addrSize ?? 2;
    let payload = Buffer.from([func & 0xFF, plcAddr & 0xFF]);
    if (includeAddr) {
        const address = Buffer.alloc(addrSize);
        if (addrSize === 1) {
            address.writeUInt8(addr & 0xFF, 0);
        } else if (addrSize === 2) {
            address.writeUInt16LE(addr & 0xFFFF, 0);
        } else {
            throw new RangeError(`addr_size inválido: ${addrSize}`);
        }
        payload = Buffer.concat([payload, address]);
    }
    payload = Buffer.concat([payload, extraData]);

    const length = options.lengthOverride === undefined
        ? payload.length
        : options.lengthOverride & 0xFF;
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
    if (frame.length < 7) {
        throw new BCM2ProtocolError(`Quadro muito curto (${frame.length} bytes)`);
    }
    if (frame[0] !== 0x05 || frame[1] !== 0x64) {
        throw new BCM2ProtocolError(
            `Cabeçalho inválido: ${frame.subarray(0, 2).toString("hex").replace(/(.{2})/g, "$1 ")}`,
        );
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

    const func = body[0];
    const plcAddr = body[1];
    if ((func & 0x40) !== 0) {
        throw new BCM2ProtocolError(
            `CLP ${plcAddr} retornou erro na função 0x${func.toString(16).toUpperCase().padStart(2, "0")}`,
            func,
        );
    }
    return { func, plcAddr, data: body.subarray(2) };
}

class BufferedTransport {
    constructor(timeout) {
        this.timeout = timeout;
        this._buffer = Buffer.alloc(0);
        this._waiters = [];
        this._socket = null;
    }

    _onData(chunk) {
        this._buffer = Buffer.concat([this._buffer, chunk]);
        this._flushWaiters();
    }

    _flushWaiters() {
        for (let index = this._waiters.length - 1; index >= 0; index -= 1) {
            const waiter = this._waiters[index];
            if (this._buffer.length >= waiter.size) {
                this._waiters.splice(index, 1);
                clearTimeout(waiter.timer);
                const result = this._buffer.subarray(0, waiter.size);
                this._buffer = this._buffer.subarray(waiter.size);
                waiter.resolve(result);
            }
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
            this._flushWaiters();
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
            const onError = (error) => {
                socket.destroy();
                reject(error);
            };
            socket.once("error", onError);
            socket.once("connect", () => {
                socket.removeListener("error", onError);
                socket.on("error", (error) => {
                    this._rejectWaiters(error);
                });
                socket.on("data", (chunk) => this._onData(chunk));
                socket.on("close", () => {
                    this._socket = null;
                    this._rejectWaiters(new BCM2Error("Conexão TCP encerrada pelo equipamento remoto"));
                });
                socket.setTimeout(this.timeout * 1000);
                socket.on("timeout", () => {
                    this._rejectWaiters(new BCM2TimeoutError("Timeout TCP"));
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
        await new Promise((resolve, reject) => {
            this._socket.write(data, (error) => {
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
        this.host = host;
        this.port = port;
    }

    async open() {
        if (this._socket) {
            return;
        }
        await new Promise((resolve, reject) => {
            const socket = dgram.createSocket("udp4");
            const onError = (error) => {
                socket.close();
                reject(error);
            };
            socket.once("error", onError);
            socket.once("listening", () => {
                socket.removeListener("error", onError);
                socket.on("error", (error) => this._rejectWaiters(error));
                socket.on("message", (chunk) => this._onData(chunk));
                this._socket = socket;
                resolve();
            });
            socket.bind(0, "0.0.0.0");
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
        this._buffer = Buffer.alloc(0);
        await new Promise((resolve, reject) => {
            this._socket.send(data, this.port, this.host, (error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            });
        });
    }
}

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
        this.portName = port;
        this.baudrate = baudrate;
        this.bytesize = bytesize;
        this.parity = parity;
        this.stopbits = stopbits;
        this.suppressEcho = suppressEcho;
    }

    async open() {
        if (this._socket) {
            return;
        }
        let SerialPort;
        try {
            ({ SerialPort } = require("serialport"));
        } catch (error) {
            throw new BCM2Error(
                "Dependência opcional 'serialport' não encontrada. Execute: npm install",
            );
        }
        await new Promise((resolve, reject) => {
            const serial = new SerialPort({
                path: this.portName,
                baudRate: this.baudrate,
                dataBits: this.bytesize,
                parity: this.parity.toLowerCase(),
                stopBits: this.stopbits,
                autoOpen: false,
            });
            serial.once("error", reject);
            serial.once("open", () => {
                serial.removeListener("error", reject);
                serial.on("error", (error) => this._rejectWaiters(error));
                serial.on("data", (chunk) => this._onData(chunk));
                serial.on("close", () => {
                    this._socket = null;
                    this._rejectWaiters(new BCM2Error("Porta serial fechada"));
                });
                this._socket = serial;
                resolve();
            });
            serial.open();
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
        await new Promise((resolve, reject) => {
            this._socket.write(data, (error) => {
                if (error) {
                    reject(error);
                } else {
                    this._socket.drain((drainError) => {
                        if (drainError) {
                            reject(drainError);
                        } else {
                            resolve();
                        }
                    });
                }
            });
        });
        if (this.suppressEcho) {
            const echo = await this.readExact(data.length);
            if (!echo.equals(data)) {
                throw new BCM2ProtocolError("Eco serial divergente dos bytes enviados");
            }
        }
    }
}

class BCM2Client {
    constructor(transport, options = {}) {
        this.transport = transport;
        this.retries = Math.max(0, options.retries ?? 2);
        this.strictCharReadLength = options.strictCharReadLength ?? false;
        this.debug = options.debug ?? false;
    }

    async open() {
        await this.transport.open();
    }

    async close() {
        await this.transport.close();
    }

    async _receiveFrame(maxSyncAttempts = 10) {
        for (let attempt = 0; attempt < maxSyncAttempts; attempt += 1) {
            const first = (await this.transport.readExact(1))[0];
            if (first !== 0x05) {
                continue;
            }
            const second = (await this.transport.readExact(1))[0];
            if (second !== 0x64) {
                throw new BCM2ProtocolError(
                    `Segundo byte de cabeçalho inesperado: 0x${second.toString(16).toUpperCase().padStart(2, "0")} `
                    + "(esperado 0x64)",
                );
            }
            const length = (await this.transport.readExact(1))[0];
            const rest = await this.transport.readExact(length + 2);
            const raw = Buffer.concat([Buffer.from([0x05, 0x64, length]), rest]);
            if (this.debug) {
                console.error(`[RX] ${raw.toString("hex").replace(/(.{2})/g, "$1 ")}`);
            }
            return decodeFrame(raw);
        }
        throw new BCM2ProtocolError(
            "Cabeçalho 0x05 0x64 não encontrado dentro do limite de tentativas",
        );
    }

    async transceive(frame) {
        let lastError;
        for (let attempt = 0; attempt <= this.retries; attempt += 1) {
            try {
                this.transport.clearInput();
                if (this.debug) {
                    console.error(`[TX] ${frame.toString("hex").replace(/(.{2})/g, "$1 ")}`);
                }
                await this.transport.write(frame);
                return await this._receiveFrame();
            } catch (error) {
                if (!(error instanceof BCM2TimeoutError)) {
                    throw error;
                }
                lastError = error;
                if (attempt >= this.retries) {
                    throw error;
                }
            }
        }
        throw lastError;
    }

    async readPort(plcAddr, portAddr) {
        const frame = encodeFrame(BCM2Function.READ_PORT, plcAddr, portAddr, Buffer.alloc(0), {
            addrSize: 1,
        });
        const response = await this.transceive(frame);
        if (response.data.length < 1) {
            throw new BCM2ProtocolError("Resposta curta para read_port");
        }
        return response.data[0];
    }

    async writePort(plcAddr, portAddr, value) {
        const frame = encodeFrame(
            BCM2Function.WRITE_PORT,
            plcAddr,
            portAddr,
            Buffer.from([value & 0xFF]),
            { addrSize: 1 },
        );
        await this.transceive(frame);
    }

    async readChar(plcAddr, addr) {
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
        const response = await this.transceive(frame);
        if (response.data.length < 1) {
            throw new BCM2ProtocolError("Resposta curta para read_char");
        }
        return response.data[0];
    }

    async writeChar(plcAddr, addr, value) {
        const frame = encodeFrame(
            BCM2Function.WRITE_CHAR,
            plcAddr,
            addr,
            Buffer.from([value & 0xFF]),
            { addrSize: 2 },
        );
        await this.transceive(frame);
    }

    async readWord(plcAddr, addr) {
        const frame = encodeFrame(BCM2Function.READ_WORD, plcAddr, addr, Buffer.alloc(0), {
            addrSize: 2,
        });
        const response = await this.transceive(frame);
        if (response.data.length < 2) {
            throw new BCM2ProtocolError("Resposta curta para read_word");
        }
        return response.data.readUInt16LE(0);
    }

    async writeWord(plcAddr, addr, value) {
        const data = Buffer.alloc(2);
        data.writeUInt16LE(value & 0xFFFF, 0);
        const frame = encodeFrame(
            BCM2Function.WRITE_WORD,
            plcAddr,
            addr,
            data,
            { addrSize: 2 },
        );
        await this.transceive(frame);
    }

    async syncClock(plcAddr, when = new Date()) {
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
        await this.transceive(frame);
    }

    async _readBytesBlock(func, plcAddr, addr, count) {
        if (!Number.isInteger(count) || count < 1 || count > 248) {
            throw new RangeError(`count deve ser 1..248 bytes (recebido ${count})`);
        }
        const frame = encodeFrame(func, plcAddr, addr, Buffer.from([count & 0xFF]), {
            addrSize: 2,
        });
        const response = await this.transceive(frame);
        if (response.data.length < count) {
            throw new BCM2ProtocolError(
                `Bloco incompleto: esperados ${count} bytes, recebidos ${response.data.length}`,
            );
        }
        return response.data.subarray(0, count);
    }

    async _writeBytesBlock(func, plcAddr, addr, values) {
        if (values.length < 1 || values.length > 248) {
            throw new RangeError(
                `Tamanho do bloco deve ser 1..248 bytes (recebido ${values.length})`,
            );
        }
        const frame = encodeFrame(func, plcAddr, addr, values, { addrSize: 2 });
        await this.transceive(frame);
    }

    async readRamBytes(plcAddr, addr, count) {
        return this._readBytesBlock(BCM2Function.READ_RAM_BLOCK, plcAddr, addr, count);
    }

    async writeRamBytes(plcAddr, addr, values) {
        await this._writeBytesBlock(BCM2Function.WRITE_RAM_BLOCK, plcAddr, addr, values);
    }

    async readEepromBytes(plcAddr, addr, count) {
        return this._readBytesBlock(BCM2Function.READ_EEPROM_BLOCK, plcAddr, addr, count);
    }

    async readIsiBytes(plcAddr, addr, count) {
        return this._readBytesBlock(BCM2Function.READ_ISI_BLOCK, plcAddr, addr, count);
    }

    async writeIsiBytes(plcAddr, addr, values) {
        await this._writeBytesBlock(BCM2Function.WRITE_ISI_BLOCK, plcAddr, addr, values);
    }

    async readRamWords(plcAddr, addr, count) {
        if (!Number.isInteger(count) || count < 1 || count > 124) {
            throw new RangeError(`count deve ser 1..124 Words (recebido ${count})`);
        }
        const raw = await this.readRamBytes(plcAddr, addr, count * 2);
        const values = [];
        for (let index = 0; index < count; index += 1) {
            values.push(raw.readUInt16LE(index * 2));
        }
        return values;
    }

    async writeRamWords(plcAddr, addr, values) {
        if (values.length < 1 || values.length > 124) {
            throw new RangeError(
                `count deve ser 1..124 Words (recebido ${values.length})`,
            );
        }
        const raw = Buffer.alloc(values.length * 2);
        values.forEach((value, index) => raw.writeUInt16LE(value & 0xFFFF, index * 2));
        await this.writeRamBytes(plcAddr, addr, raw);
    }

    async readDigitalEvents(plcAddr, writePtrAddr, readPtrAddr, clearStack = true) {
        const writePtr = await this.readWord(plcAddr, writePtrAddr);
        const readPtr = await this.readWord(plcAddr, readPtrAddr);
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
            const chunkLen = Math.min(246, byteLen - offset);
            const raw = await this.readRamBytes(plcAddr, readPtr + offset, chunkLen);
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
            await this.writeWord(plcAddr, writePtrAddr, readPtr);
        }
        return events;
    }
}

function decodeSoeTimeBase(low, high) {
    const seconds = ((high & 0x3FFF) << 16) | (low & 0xFFFF);
    return new Date(SOE_EPOCH_MS + seconds * 1000);
}

function encodeSoeTimeBase(date) {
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
    TcpTransport,
    UdpTransport,
    SerialTransport,
    BCM2Client,
    crc16Modbus,
    encodeFrame,
    decodeFrame,
    decodeSoeTimeBase,
    encodeSoeTimeBase,
};
