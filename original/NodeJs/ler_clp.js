#!/usr/bin/env node
"use strict";

const {
    BCM2Client,
    BCM2CrcError,
    BCM2Error,
    BCM2ProtocolError,
    BCM2TimeoutError,
    TcpTransport,
    UdpTransport,
} = require("./bcm2_plc");

const DEFAULT_IP = "10.128.19.233";
const DEFAULT_PORT = 501;
const DEFAULT_PLC_ID = 1;
const DEFAULT_READS = [{ type: "words", addr: 0x9528, count: 4 }];
const TYPES = new Set([
    "word",
    "words",
    "bytes",
    "char",
    "port",
    "eeprom",
    "isi",
    "clock",
]);

function usage() {
    return [
        "Uso: node ler_clp.js [opções]",
        "",
        "Opções:",
        "  --ip <ip>                 IP do CLP (padrão: 10.128.19.233)",
        "  --port <porta>            Porta TCP/UDP (padrão: 501)",
        "  --id <1..126>             ID do CLP (padrão: 1)",
        "  --udp                     Usa UDP/IP em vez de TCP/IP",
        "  --type <tipo>             word|words|bytes|char|port|eeprom|isi|clock",
        "  --addr <endereço>         Decimal ou hexadecimal (ex.: 0x9528)",
        "  --count <quantidade>      Quantidade para words/bytes/eeprom/isi",
        "  --write                   Ativa o modo escrita",
        "  --values <valores>        Valores separados por espaço ou vírgula",
        "  --timeout <segundos>      Timeout de comunicação (padrão: 2)",
        "  --retries <quantidade>    Retentativas em timeout (padrão: 2)",
        "  --strict-char-len         Usa LEN=4 na leitura de char",
        "  --loop <segundos>         Intervalo para leitura contínua",
        "  --debug                   Mostra quadros TX/RX no stderr",
        "  --json                    Emite JSON padrão no stdout",
        "  --help                    Mostra esta ajuda",
    ].join("\n");
}

function parseNumber(value, label) {
    if (
        (typeof value !== "string" && typeof value !== "number")
        || (typeof value === "string" && value.trim() === "")
    ) {
        throw new RangeError(`${label} inválido`);
    }
    const number = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(number)) {
        throw new RangeError(`${label} inválido: ${value}`);
    }
    return number;
}

function parseInteger(value, label) {
    const number = parseNumber(value, label);
    if (!Number.isInteger(number)) {
        throw new RangeError(`${label} deve ser inteiro`);
    }
    return number;
}

function parseAddress(value) {
    if (!/^[-+]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(value)) {
        throw new RangeError(`Endereço inválido: ${value}`);
    }
    const address = value.toLowerCase().startsWith("0x")
        ? Number.parseInt(value.slice(2), 16)
        : Number.parseInt(value, 10);
    if (!Number.isSafeInteger(address)) {
        throw new RangeError(`Endereço inválido: ${value}`);
    }
    return address;
}

function parseArgs(argv) {
    const args = {
        ip: DEFAULT_IP,
        port: DEFAULT_PORT,
        id: DEFAULT_PLC_ID,
        udp: false,
        type: "word",
        addr: null,
        count: 1,
        write: false,
        values: null,
        timeout: 2,
        retries: 2,
        strictCharLen: false,
        loop: 0,
        debug: false,
        json: false,
        help: false,
    };
    const valueOptions = new Map([
        ["--ip", "ip"],
        ["--port", "port"],
        ["--id", "id"],
        ["--type", "type"],
        ["--addr", "addr"],
        ["--count", "count"],
        ["--timeout", "timeout"],
        ["--retries", "retries"],
        ["--loop", "loop"],
    ]);
    const flags = new Map([
        ["--udp", "udp"],
        ["--write", "write"],
        ["--strict-char-len", "strictCharLen"],
        ["--debug", "debug"],
        ["--json", "json"],
        ["--help", "help"],
    ]);

    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (flags.has(token)) {
            args[flags.get(token)] = true;
            continue;
        }
        if (token === "--values") {
            const values = [];
            while (index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
                index += 1;
                values.push(argv[index]);
            }
            args.values = values;
            continue;
        }
        if (valueOptions.has(token)) {
            if (index + 1 >= argv.length) {
                throw new RangeError(`Falta valor para ${token}`);
            }
            index += 1;
            args[valueOptions.get(token)] = argv[index];
            continue;
        }
        if (token.startsWith("--")) {
            throw new RangeError(`Opção desconhecida: ${token}`);
        }
        throw new RangeError(`Argumento inesperado: ${token}`);
    }

    args.port = parseInteger(args.port, "--port");
    args.id = parseInteger(args.id, "--id");
    args.count = parseInteger(args.count, "--count");
    args.timeout = parseNumber(args.timeout, "--timeout");
    args.retries = parseInteger(args.retries, "--retries");
    args.loop = parseNumber(args.loop, "--loop");
    args.addr = args.addr === null ? null : parseAddress(args.addr);

    if (!TYPES.has(args.type)) {
        throw new RangeError(`Tipo inválido: ${args.type}`);
    }
    if (args.port < 1 || args.port > 65535) {
        throw new RangeError("--port deve ser 1..65535");
    }
    if (args.id < 1 || args.id > 126) {
        throw new RangeError("--id deve ser 1..126");
    }
    if (args.count < 1) {
        throw new RangeError("--count deve ser maior que zero");
    }
    if (args.timeout <= 0) {
        throw new RangeError("--timeout deve ser maior que zero");
    }
    if (args.retries < 0) {
        throw new RangeError("--retries deve ser zero ou maior");
    }
    if (args.loop < 0) {
        throw new RangeError("--loop deve ser zero ou maior");
    }
    return args;
}

function parseValues(rawValues) {
    if (!rawValues) {
        return [];
    }
    const values = [];
    for (const token of rawValues) {
        for (const part of token.split(",")) {
            const trimmed = part.trim();
            if (trimmed === "") {
                continue;
            }
            if (!/^[-+]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(trimmed)) {
                throw new RangeError(`Valor inválido: ${trimmed}`);
            }
            const value = trimmed.toLowerCase().startsWith("0x")
                ? Number.parseInt(trimmed.slice(2), 16)
                : Number.parseInt(trimmed, 10);
            if (!Number.isSafeInteger(value)) {
                throw new RangeError(`Valor inválido: ${trimmed}`);
            }
            values.push(value);
        }
    }
    return values;
}

function addressHex(address, digits = 4) {
    return `0x${address.toString(16).toUpperCase().padStart(digits, "0")}`;
}

async function readRecord(plc, plcId, type, addr, count) {
    if (type === "word") {
        const value = await plc.readWord(plcId, addr);
        return {
            type: "word",
            address: addr,
            address_hex: addressHex(addr),
            count: 1,
            values: [value],
            items: [{
                address: addr,
                address_hex: addressHex(addr),
                value,
                hex: addressHex(value),
            }],
        };
    }
    if (type === "words") {
        const values = await plc.readRamWords(plcId, addr, count);
        return {
            type: "words",
            address: addr,
            address_hex: addressHex(addr),
            count: values.length,
            values,
            items: values.map((value, index) => {
                const itemAddr = addr + index * 2;
                return {
                    address: itemAddr,
                    address_hex: addressHex(itemAddr),
                    value,
                    hex: addressHex(value),
                };
            }),
        };
    }
    if (["bytes", "eeprom", "isi"].includes(type)) {
        let raw;
        if (type === "bytes") {
            raw = await plc.readRamBytes(plcId, addr, count);
        } else if (type === "eeprom") {
            raw = await plc.readEepromBytes(plcId, addr, count);
        } else {
            raw = await plc.readIsiBytes(plcId, addr, count);
        }
        return {
            type,
            address: addr,
            address_hex: addressHex(addr),
            count: raw.length,
            values: [...raw],
            hex: raw.toString("hex").replace(/(.{2})/g, "$1 ").trim(),
        };
    }
    if (type === "char") {
        const value = await plc.readChar(plcId, addr);
        return {
            type: "char",
            address: addr,
            address_hex: addressHex(addr),
            count: 1,
            values: [value],
            items: [{
                address: addr,
                address_hex: addressHex(addr),
                value,
                hex: `0x${value.toString(16).toUpperCase().padStart(2, "0")}`,
            }],
        };
    }
    if (type === "port") {
        const value = await plc.readPort(plcId, addr);
        return {
            type: "port",
            address: addr,
            address_hex: addressHex(addr, 2),
            count: 1,
            values: [value],
            binary: `0b${value.toString(2).padStart(8, "0")}`,
        };
    }
    throw new RangeError(`Tipo de leitura inválido: ${type}`);
}

async function writeRecord(plc, plcId, type, addr, values) {
    if (type === "clock") {
        await plc.syncClock(plcId);
        return { action: "write", type: "clock", written: true };
    }
    if (addr === null) {
        throw new RangeError("Informe --addr para escrever em memória/porta.");
    }
    if (values.length === 0) {
        throw new RangeError("Informe ao menos um valor em --values.");
    }
    if (type === "word") {
        if (values.length !== 1) {
            throw new RangeError("Para --type word informe exatamente 1 valor.");
        }
        const value = values[0] & 0xFFFF;
        await plc.writeWord(plcId, addr, value);
        return {
            action: "write",
            type: "word",
            address: addr,
            address_hex: addressHex(addr),
            count: 1,
            values: [value],
            items: [{
                address: addr,
                address_hex: addressHex(addr),
                value,
                hex: addressHex(value),
            }],
            written: true,
        };
    }
    if (type === "words") {
        const normalized = values.map((value) => value & 0xFFFF);
        await plc.writeRamWords(plcId, addr, normalized);
        return {
            action: "write",
            type: "words",
            address: addr,
            address_hex: addressHex(addr),
            count: normalized.length,
            values: normalized,
            items: normalized.map((value, index) => {
                const itemAddr = addr + index * 2;
                return {
                    address: itemAddr,
                    address_hex: addressHex(itemAddr),
                    value,
                    hex: addressHex(value),
                };
            }),
            written: true,
        };
    }
    if (["bytes", "isi"].includes(type)) {
        for (const value of values) {
            if (value < 0 || value > 255) {
                throw new RangeError(`Valor fora de 0..255 para byte: ${value}`);
            }
        }
        const raw = Buffer.from(values);
        if (type === "bytes") {
            await plc.writeRamBytes(plcId, addr, raw);
        } else {
            await plc.writeIsiBytes(plcId, addr, raw);
        }
        return {
            action: "write",
            type,
            address: addr,
            address_hex: addressHex(addr),
            count: values.length,
            values,
            hex: raw.toString("hex").replace(/(.{2})/g, "$1 ").trim(),
            written: true,
        };
    }
    if (type === "char") {
        if (values.length !== 1) {
            throw new RangeError("Para --type char informe exatamente 1 valor.");
        }
        const value = values[0];
        if (value < 0 || value > 255) {
            throw new RangeError(`Valor fora de 0..255 para char: ${value}`);
        }
        await plc.writeChar(plcId, addr, value);
        return {
            action: "write",
            type: "char",
            address: addr,
            address_hex: addressHex(addr),
            count: 1,
            values: [value],
            items: [{
                address: addr,
                address_hex: addressHex(addr),
                value,
                hex: `0x${value.toString(16).toUpperCase().padStart(2, "0")}`,
            }],
            written: true,
        };
    }
    if (type === "port") {
        if (values.length !== 1) {
            throw new RangeError("Para --type port informe exatamente 1 valor.");
        }
        const value = values[0];
        if (value < 0 || value > 255) {
            throw new RangeError(`Valor fora de 0..255 para port: ${value}`);
        }
        await plc.writePort(plcId, addr, value);
        return {
            action: "write",
            type: "port",
            address: addr,
            address_hex: addressHex(addr, 2),
            count: 1,
            values: [value],
            binary: `0b${value.toString(2).padStart(8, "0")}`,
            written: true,
        };
    }
    if (type === "eeprom") {
        throw new RangeError("EEPROM é somente leitura no protocolo BCM2.");
    }
    throw new RangeError(`Tipo de escrita inválido: ${type}`);
}

function printReadResult(result) {
    if (["word", "words"].includes(result.type)) {
        for (const item of result.items) {
            console.log(
                `[Word]   ${item.address_hex} (${item.address}) = ${item.value} (${item.hex})`,
            );
        }
    } else if (["bytes", "eeprom", "isi"].includes(result.type)) {
        const label = { bytes: "RAM", eeprom: "EEPROM", isi: "ISI" }[result.type];
        console.log(
            `[${label.padEnd(6)}] ${result.address_hex} (${result.address}, ${result.count} B) = ${result.hex}`,
        );
    } else if (result.type === "char") {
        const item = result.items[0];
        console.log(
            `[Char]   ${item.address_hex} (${item.address}) = ${item.value} (${item.hex})`,
        );
    } else if (result.type === "port") {
        console.log(
            `[Port]   ${result.address} = ${result.values[0]} (${result.binary})`,
        );
    }
}

function printWriteResult(result) {
    if (result.type === "clock") {
        console.log("[Write]  Relógio do CLP sincronizado com sucesso.");
    } else if (["word", "words"].includes(result.type)) {
        for (const item of result.items) {
            console.log(
                `[Write]  Word ${item.address_hex} (${item.address}) <- ${item.value} (${item.hex}) OK`,
            );
        }
    } else if (["bytes", "isi"].includes(result.type)) {
        const label = result.type === "bytes" ? "RAM" : "ISI";
        console.log(
            `[Write]  ${label} ${result.address_hex} (${result.address}, ${result.count} B) <- ${result.hex} OK`,
        );
    } else if (result.type === "char") {
        const item = result.items[0];
        console.log(
            `[Write]  Char ${item.address_hex} (${item.address}) <- ${item.value} (${item.hex}) OK`,
        );
    } else if (result.type === "port") {
        console.log(
            `[Write]  Port ${result.address_hex} <- ${result.values[0]} (${result.binary}) OK`,
        );
    }
}

function jsonEnvelope(args, ok, results, error = null) {
    return {
        ok,
        ip: args.ip,
        port: args.port,
        protocol: args.udp ? "udp" : "tcp",
        plc_id: args.id,
        timestamp: new Date().toISOString(),
        results,
        error,
    };
}

function classifyError(error) {
    if (error instanceof BCM2TimeoutError) {
        return "BCM2_TIMEOUT";
    }
    if (error instanceof BCM2CrcError) {
        return "BCM2_CRC_ERROR";
    }
    if (error instanceof BCM2ProtocolError) {
        return "BCM2_PROTOCOL_ERROR";
    }
    return "BCM2_ERROR";
}

function sleep(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

async function main(argv = process.argv.slice(2)) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (error) {
        console.error(error.message);
        console.error(usage());
        process.exitCode = 3;
        return;
    }

    if (args.help) {
        console.log(usage());
        return;
    }

    const transport = args.udp
        ? new UdpTransport(args.ip, args.port, args.timeout)
        : new TcpTransport(args.ip, args.port, args.timeout);
    const client = new BCM2Client(transport, {
        retries: args.retries,
        strictCharReadLength: args.strictCharLen,
        debug: args.debug,
    });

    if (!args.json) {
        const protocol = args.udp ? "UDP" : "TCP";
        console.log(
            `Conectando em ${args.ip}:${args.port} (${protocol}), CLP ID=${args.id}...`,
        );
    }

    try {
        const values = args.write ? parseValues(args.values) : [];
        if (!args.write && args.type === "clock") {
            throw new RangeError("--type clock só pode ser usado com --write.");
        }
        await client.open();

        if (args.write) {
            const result = await writeRecord(client, args.id, args.type, args.addr, values);
            if (args.json) {
                console.log(JSON.stringify(jsonEnvelope(args, true, [result])));
            } else {
                printWriteResult(result);
            }
        } else {
            const reads = args.addr === null
                ? DEFAULT_READS
                : [{ type: args.type, addr: args.addr, count: args.count }];
            while (true) {
                const results = [];
                for (const read of reads) {
                    results.push(
                        await readRecord(client, args.id, read.type, read.addr, read.count),
                    );
                }
                if (args.json) {
                    console.log(JSON.stringify(jsonEnvelope(args, true, results)));
                } else {
                    for (const result of results) {
                        printReadResult(result);
                    }
                }
                if (args.loop <= 0) {
                    break;
                }
                if (!args.json) {
                    console.log("-".repeat(40));
                }
                await sleep(args.loop);
            }
        }
    } catch (error) {
        if (error instanceof BCM2Error) {
            const envelopeError = {
                code: classifyError(error),
                message: error.message,
            };
            if (error instanceof BCM2ProtocolError && error.statusCode !== null) {
                envelopeError.status_code = error.statusCode;
            }
            if (args.json) {
                console.log(JSON.stringify(jsonEnvelope(args, false, [], envelopeError)));
            } else {
                console.error(`Erro BCM2: ${error.message}`);
            }
            process.exitCode = 1;
        } else if (error instanceof RangeError || error instanceof TypeError) {
            const envelopeError = {
                code: "INVALID_ARGUMENT",
                message: error.message,
            };
            if (args.json) {
                console.log(JSON.stringify(jsonEnvelope(args, false, [], envelopeError)));
            } else {
                console.error(`Parâmetro inválido: ${error.message}`);
            }
            process.exitCode = 3;
        } else {
            const envelopeError = {
                code: "SOCKET_ERROR",
                message: error.message,
            };
            if (args.json) {
                console.log(JSON.stringify(jsonEnvelope(args, false, [], envelopeError)));
            } else {
                console.error(`Erro de rede/socket: ${error.message}`);
            }
            process.exitCode = 2;
        }
    } finally {
        await client.close().catch(() => {});
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    parseArgs,
    parseValues,
    readRecord,
    writeRecord,
    main,
};
