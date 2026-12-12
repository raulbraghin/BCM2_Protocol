#!/usr/bin/env node
"use strict";

/**
 * CLI de leitura/escrita no CLP BCM (protocolo BCM2).
 *
 * Correções em relação à versão original:
 *  - Endereços e valores validados (sem truncamento silencioso em 16 bits).
 *  - Tabela de tags opcional (--tags/--tag) com controle de acesso e faixa.
 *  - Verificação pós-escrita (leitura de conferência).
 *  - --dry-run para simular sem escrever.
 *  - --redact para não expor IP/porta em logs e respostas.
 *  - Timestamp sempre UTC (ISO-8601 com "Z") e schema_version.
 *  - Exit code 4 para escrita negada pela política local.
 *  - Reconexão automática no modo --loop.
 */

const fs = require("fs");
const path = require("path");

const {
    BCM2Client,
    BCM2CrcError,
    BCM2Error,
    BCM2ProtocolError,
    BCM2ResponseMismatchError,
    BCM2TimeoutError,
    BCM2WriteDeniedError,
    TcpTransport,
    UdpTransport,
    MAX_BLOCK_BYTES,
    MAX_BLOCK_WORDS,
} = require("./bcm2_plc");

const SCHEMA_VERSION = 1;
const DEFAULT_IP = "10.128.19.233";
const DEFAULT_PORT = 501;
const DEFAULT_PLC_ID = 1;
const DEFAULT_READS = [{ type: "words", addr: 0x9528, count: 4 }];

const EXIT = Object.freeze({
    OK: 0,
    BCM2: 1,
    SOCKET: 2,
    ARGUMENT: 3,
    WRITE_DENIED: 4,
});

const TYPE_INFO = Object.freeze({
    port: { writable: true, maxAddr: 0xFF, maxCount: 1, valueMax: 0xFF, step: 1 },
    char: { writable: true, maxAddr: 0xFFFF, maxCount: 1, valueMax: 0xFF, step: 1 },
    word: { writable: true, maxAddr: 0xFFFF, maxCount: 1, valueMax: 0xFFFF, step: 2 },
    words: {
        writable: true,
        maxAddr: 0xFFFF,
        maxCount: MAX_BLOCK_WORDS,
        valueMax: 0xFFFF,
        step: 2,
    },
    bytes: {
        writable: true,
        maxAddr: 0xFFFF,
        maxCount: MAX_BLOCK_BYTES,
        valueMax: 0xFF,
        step: 1,
    },
    isi: {
        writable: true,
        maxAddr: 0xFFFF,
        maxCount: MAX_BLOCK_BYTES,
        valueMax: 0xFF,
        step: 1,
    },
    eeprom: {
        writable: false,
        maxAddr: 0xFFFF,
        maxCount: MAX_BLOCK_BYTES,
        valueMax: 0xFF,
        step: 1,
    },
    clock: { writable: true, maxAddr: 0, maxCount: 1, valueMax: 0, step: 0 },
});

const TYPES = new Set(Object.keys(TYPE_INFO));

function usage() {
    return [
        "Uso: node ler_clp.js [opções]",
        "",
        "Conexão:",
        "  --ip <ip>                 IP do CLP (padrão: 10.128.19.233)",
        "  --port <porta>            Porta TCP/UDP (padrão: 501)",
        "  --id <1..126>             ID do CLP (padrão: 1)",
        "  --udp                     Usa UDP/IP em vez de TCP/IP",
        "  --timeout <segundos>      Timeout de comunicação (padrão: 2, máx: 60)",
        "  --retries <0..10>         Retentativas em timeout/CRC (padrão: 2)",
        "",
        "Leitura/escrita:",
        "  --type <tipo>             word|words|bytes|char|port|eeprom|isi|clock",
        "  --addr <endereço>         Decimal ou hexadecimal (ex.: 0x9528)",
        "  --count <quantidade>      Words: 1..124; bytes/eeprom/isi: 1..248",
        "  --write                   Ativa o modo escrita",
        "  --values <valores>        Valores separados por espaço ou vírgula",
        "  --verify / --no-verify    Confere a escrita lendo de volta (padrão: verifica)",
        "  --dry-run                 Monta a operação sem enviar nada ao CLP",
        "",
        "Segurança:",
        "  --tags <arquivo.json>     Tabela de tags (nome -> tipo/endereço/faixa)",
        "  --tag <nome>              Usa uma tag da tabela (substitui --type/--addr)",
        "  --redact                  Oculta IP/porta nas respostas e mensagens",
        "  --strict-char-len         Usa LEN=4 na leitura de char",
        "",
        "Execução:",
        "  --loop <segundos>         Intervalo para leitura contínua (reconecta em falha)",
        "  --debug                   Mostra quadros TX/RX no stderr",
        "  --json                    Emite JSON padrão no stdout",
        "  --help                    Mostra esta ajuda",
        "",
        "Exit codes: 0=ok 1=BCM2 2=socket 3=argumento 4=escrita negada",
        "",
        "Em planta com vários CLPs, informe --ip, --port e --id de cada equipamento.",
    ].join("\n");
}

/* ---------------------------------------------------------------------- */
/* Parsing e validação                                                    */
/* ---------------------------------------------------------------------- */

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
    const text = String(value).trim();
    if (!/^-?\d+$/.test(text)) {
        throw new RangeError(`${label} deve ser inteiro: ${value}`);
    }
    return Number.parseInt(text, 10);
}

function parseAddress(value, label = "Endereço") {
    const text = String(value).trim();
    if (!/^(?:0[xX][0-9a-fA-F]{1,4}|\d{1,5})$/.test(text)) {
        throw new RangeError(`${label} inválido: ${value}`);
    }
    const address = text.toLowerCase().startsWith("0x")
        ? Number.parseInt(text.slice(2), 16)
        : Number.parseInt(text, 10);
    if (!Number.isSafeInteger(address) || address < 0 || address > 0xFFFF) {
        throw new RangeError(`${label} inválido: ${value} (esperado 0..65535)`);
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
        typeProvided: false,
        addr: null,
        count: 1,
        countProvided: false,
        write: false,
        values: null,
        timeout: 2,
        retries: 2,
        strictCharLen: false,
        loop: 0,
        debug: false,
        json: false,
        help: false,
        redact: false,
        verify: true,
        dryRun: false,
        tagsFile: null,
        tag: null,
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
        ["--tags", "tagsFile"],
        ["--tag", "tag"],
    ]);
    const flags = new Map([
        ["--udp", "udp"],
        ["--write", "write"],
        ["--strict-char-len", "strictCharLen"],
        ["--debug", "debug"],
        ["--json", "json"],
        ["--help", "help"],
        ["--redact", "redact"],
        ["--verify", "verify"],
        ["--dry-run", "dryRun"],
    ]);

    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (flags.has(token)) {
            args[flags.get(token)] = true;
            continue;
        }
        if (token === "--no-verify") {
            args.verify = false;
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
            const key = valueOptions.get(token);
            args[key] = argv[index];
            if (key === "type") {
                args.typeProvided = true;
            }
            if (key === "count") {
                args.countProvided = true;
            }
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
    args.addr = args.addr === null ? null : parseAddress(args.addr, "--addr");

    if (!TYPES.has(args.type)) {
        throw new RangeError(`Tipo inválido: ${args.type} (use ${[...TYPES].join(", ")})`);
    }
    if (args.port < 1 || args.port > 65535) {
        throw new RangeError("--port deve ser 1..65535");
    }
    if (args.id < 1 || args.id > 126) {
        throw new RangeError("--id deve ser 1..126");
    }
    if (args.timeout < 0.1 || args.timeout > 60) {
        throw new RangeError("--timeout deve ser 0.1..60 segundos");
    }
    if (args.retries < 0 || args.retries > 10) {
        throw new RangeError("--retries deve ser 0..10");
    }
    if (args.loop < 0) {
        throw new RangeError("--loop deve ser zero ou maior");
    }
    if (typeof args.ip !== "string" || !/^[0-9a-fA-F:.]+$/.test(args.ip)) {
        throw new RangeError(`--ip inválido: ${args.ip}`);
    }
    if (args.tag !== null && args.tagsFile === null) {
        throw new RangeError("--tag exige --tags <arquivo.json>");
    }
    if (args.tag !== null && (args.typeProvided || args.addr !== null)) {
        throw new RangeError("Com --tag não informe --type/--addr (vêm da tabela de tags)");
    }
    if (args.tag !== null && args.countProvided) {
        throw new RangeError("Com --tag não informe --count (vem da tabela de tags)");
    }
    if (args.tag === null) {
        validateRange(args.type, args.addr, args.count);
    }
    if (args.dryRun && !args.write) {
        throw new RangeError("--dry-run só faz sentido com --write.");
    }
    return args;
}

function validateRange(type, addr, count) {
    const info = TYPE_INFO[type];
    if (!info) {
        throw new RangeError(`Tipo inválido: ${type}`);
    }
    if (type === "clock") {
        return;
    }
    if (addr === null) {
        return;
    }
    if (!Number.isInteger(addr) || addr < 0 || addr > info.maxAddr) {
        throw new RangeError(
            `Endereço ${addr} fora da faixa para ${type} (0..${info.maxAddr})`,
        );
    }
    if (!Number.isInteger(count) || count < 1 || count > info.maxCount) {
        throw new RangeError(
            `--count deve ser 1..${info.maxCount} para ${type} (recebido ${count})`,
        );
    }
    const last = addr + (count - 1) * info.step;
    if (last > 0xFFFF) {
        throw new RangeError(
            `A leitura termina em 0x${last.toString(16).toUpperCase()}, acima de 0xFFFF`,
        );
    }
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
            if (!/^-?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(trimmed)) {
                throw new RangeError(`Valor inválido: ${trimmed}`);
            }
            const negative = trimmed.startsWith("-");
            const body = negative ? trimmed.slice(1) : trimmed;
            const value = body.toLowerCase().startsWith("0x")
                ? Number.parseInt(body.slice(2), 16)
                : Number.parseInt(body, 10);
            if (!Number.isSafeInteger(value)) {
                throw new RangeError(`Valor inválido: ${trimmed}`);
            }
            values.push(negative ? -value : value);
        }
    }
    return values;
}

function validateValues(type, values) {
    const info = TYPE_INFO[type];
    if (!info) {
        throw new RangeError(`Tipo inválido: ${type}`);
    }
    if (type === "eeprom") {
        throw new RangeError("EEPROM é somente leitura no protocolo BCM2.");
    }
    if (type === "clock") {
        if (values.length !== 0) {
            throw new RangeError("--type clock não aceita --values");
        }
        return;
    }
    if (values.length === 0) {
        throw new RangeError("Informe ao menos um valor em --values.");
    }
    if (["word", "char", "port"].includes(type) && values.length !== 1) {
        throw new RangeError(`Para --type ${type} informe exatamente 1 valor.`);
    }
    if (values.length > info.maxCount) {
        throw new RangeError(
            `Para --type ${type} informe no máximo ${info.maxCount} valores.`,
        );
    }
    values.forEach((value, index) => {
        if (value < 0 || value > info.valueMax) {
            throw new RangeError(
                `Valor[${index}] = ${value} fora de 0..${info.valueMax} para ${type}. `
                + "A versão original truncava o valor silenciosamente.",
            );
        }
    });
}

/* ---------------------------------------------------------------------- */
/* Tabela de tags                                                         */
/* ---------------------------------------------------------------------- */

function loadTagTable(file) {
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
    } catch (error) {
        throw new RangeError(`Não foi possível ler a tabela de tags: ${error.message}`);
    }
    const tags = parsed && typeof parsed === "object" && parsed.tags
        ? parsed.tags
        : parsed;
    if (!tags || typeof tags !== "object" || Array.isArray(tags)) {
        throw new RangeError("Tabela de tags inválida: esperado objeto");
    }
    return tags;
}

function applyTag(args, tags) {
    if (args.tag === null) {
        return;
    }
    const tag = tags[args.tag];
    if (!tag || typeof tag !== "object") {
        throw new RangeError(`Tag não encontrada: ${args.tag}`);
    }
    if (!TYPES.has(tag.type) || tag.type === "clock") {
        throw new RangeError(`Tag ${args.tag}: tipo inválido (${tag.type})`);
    }
    args.type = tag.type;
    args.addr = parseAddress(tag.address, `Endereço da tag ${args.tag}`);
    args.count = tag.count === undefined
        ? 1
        : parseInteger(tag.count, `count da tag ${args.tag}`);
    if (tag.plc_id !== undefined) {
        args.id = parseInteger(tag.plc_id, `plc_id da tag ${args.tag}`);
        if (args.id < 1 || args.id > 126) {
            throw new RangeError(`Tag ${args.tag}: plc_id deve ser 1..126`);
        }
    }
    validateRange(args.type, args.addr, args.count);
    args.tagAccess = String(tag.access ?? "r").toLowerCase();
    args.tagMin = tag.min === undefined ? null : parseInteger(tag.min, "min");
    args.tagMax = tag.max === undefined ? null : parseInteger(tag.max, "max");
}

function enforceTagPolicy(args, values) {
    if (args.tag === null || !args.write) {
        return;
    }
    if (!["rw", "wr", "w"].includes(args.tagAccess)) {
        throw new BCM2WriteDeniedError(
            `Tag ${args.tag} é somente leitura (access=${args.tagAccess})`,
        );
    }
    values.forEach((value, index) => {
        if (args.tagMin !== null && value < args.tagMin) {
            throw new BCM2WriteDeniedError(
                `Valor[${index}]=${value} abaixo do mínimo da tag ${args.tag} (${args.tagMin})`,
            );
        }
        if (args.tagMax !== null && value > args.tagMax) {
            throw new BCM2WriteDeniedError(
                `Valor[${index}]=${value} acima do máximo da tag ${args.tag} (${args.tagMax})`,
            );
        }
    });
}

/* ---------------------------------------------------------------------- */
/* Operações                                                              */
/* ---------------------------------------------------------------------- */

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

async function writeRecord(plc, plcId, type, addr, values, options = {}) {
    const dryRun = options.dryRun === true;

    if (type === "clock") {
        if (!dryRun) {
            await plc.syncClock(plcId);
        }
        return { action: "write", type: "clock", written: !dryRun, dry_run: dryRun };
    }
    if (addr === null) {
        throw new RangeError("Informe --addr para escrever em memória/porta.");
    }
    validateValues(type, values);

    if (type === "word") {
        const value = values[0];
        if (!dryRun) {
            await plc.writeWord(plcId, addr, value);
        }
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
            written: !dryRun,
            dry_run: dryRun,
        };
    }
    if (type === "words") {
        const normalized = [...values];
        if (!dryRun) {
            await plc.writeRamWords(plcId, addr, normalized);
        }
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
            written: !dryRun,
            dry_run: dryRun,
        };
    }
    if (["bytes", "isi"].includes(type)) {
        const raw = Buffer.from(values);
        if (!dryRun) {
            if (type === "bytes") {
                await plc.writeRamBytes(plcId, addr, raw);
            } else {
                await plc.writeIsiBytes(plcId, addr, raw);
            }
        }
        return {
            action: "write",
            type,
            address: addr,
            address_hex: addressHex(addr),
            count: values.length,
            values: [...values],
            hex: raw.toString("hex").replace(/(.{2})/g, "$1 ").trim(),
            written: !dryRun,
            dry_run: dryRun,
        };
    }
    if (type === "char") {
        const value = values[0];
        if (!dryRun) {
            await plc.writeChar(plcId, addr, value);
        }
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
            written: !dryRun,
            dry_run: dryRun,
        };
    }
    if (type === "port") {
        const value = values[0];
        if (!dryRun) {
            await plc.writePort(plcId, addr, value);
        }
        return {
            action: "write",
            type: "port",
            address: addr,
            address_hex: addressHex(addr, 2),
            count: 1,
            values: [value],
            binary: `0b${value.toString(2).padStart(8, "0")}`,
            written: !dryRun,
            dry_run: dryRun,
        };
    }
    throw new RangeError(`Tipo de escrita inválido: ${type}`);
}

/** Relê o que foi escrito e compara com o esperado. */
async function verifyWrite(plc, plcId, record) {
    if (record.type === "clock") {
        return { checked: false, ok: null, reason: "clock não é verificável por leitura" };
    }
    const actual = await readRecord(plc, plcId, record.type, record.address, record.count);
    const expectedValues = record.values;
    const actualValues = actual.values;
    const ok = expectedValues.length === actualValues.length
        && expectedValues.every((value, index) => value === actualValues[index]);
    return {
        checked: true,
        ok,
        expected: expectedValues,
        actual: actualValues,
    };
}

/* ---------------------------------------------------------------------- */
/* Saída                                                                  */
/* ---------------------------------------------------------------------- */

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
        console.log(
            result.dry_run
                ? "[DryRun] Sincronização de relógio NÃO enviada."
                : "[Write]  Relógio do CLP sincronizado com sucesso.",
        );
    } else if (["word", "words"].includes(result.type)) {
        for (const item of result.items) {
            console.log(
                `[${result.dry_run ? "DryRun" : "Write"}]  Word ${item.address_hex} (${item.address}) `
                + `<- ${item.value} (${item.hex})${result.dry_run ? "" : " OK"}`,
            );
        }
    } else if (["bytes", "isi"].includes(result.type)) {
        const label = result.type === "bytes" ? "RAM" : "ISI";
        console.log(
            `[${result.dry_run ? "DryRun" : "Write"}]  ${label} ${result.address_hex} `
            + `(${result.address}, ${result.count} B) <- ${result.hex}${result.dry_run ? "" : " OK"}`,
        );
    } else if (result.type === "char") {
        const item = result.items[0];
        console.log(
            `[${result.dry_run ? "DryRun" : "Write"}]  Char ${item.address_hex} (${item.address}) `
            + `<- ${item.value} (${item.hex})${result.dry_run ? "" : " OK"}`,
        );
    } else if (result.type === "port") {
        console.log(
            `[${result.dry_run ? "DryRun" : "Write"}]  Port ${result.address_hex} `
            + `<- ${result.values[0]} (${result.binary})${result.dry_run ? "" : " OK"}`,
        );
    }
}

function buildEnvelope(args, ok, results, error = null) {
    return {
        schema_version: SCHEMA_VERSION,
        ok,
        timestamp: new Date().toISOString(),
        protocol: args.udp ? "udp" : "tcp",
        plc_id: args.id,
        ip: args.redact ? null : args.ip,
        port: args.redact ? null : args.port,
        tag: args.tag || null,
        results,
        error,
    };
}

function redactMessage(args, message) {
    let text = String(message);
    if (!args.redact) {
        return text;
    }
    if (args.ip) {
        text = text.split(args.ip).join("***");
    }
    return text;
}

function classifyError(error) {
    if (error instanceof BCM2WriteDeniedError) {
        return "WRITE_DENIED";
    }
    if (error instanceof BCM2TimeoutError) {
        return "BCM2_TIMEOUT";
    }
    if (error instanceof BCM2CrcError) {
        return "BCM2_CRC_ERROR";
    }
    if (error instanceof BCM2ResponseMismatchError) {
        return "BCM2_RESPONSE_MISMATCH";
    }
    if (error instanceof BCM2ProtocolError) {
        return "BCM2_PROTOCOL_ERROR";
    }
    return "BCM2_ERROR";
}

function sleep(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/* ---------------------------------------------------------------------- */
/* Main                                                                   */
/* ---------------------------------------------------------------------- */

async function main(argv = process.argv.slice(2)) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (error) {
        console.error(error.message);
        console.error(usage());
        process.exitCode = EXIT.ARGUMENT;
        return;
    }

    if (args.help) {
        console.log(usage());
        return;
    }

    let tags = null;
    if (args.tagsFile) {
        try {
            tags = loadTagTable(args.tagsFile);
            applyTag(args, tags);
        } catch (error) {
            console.error(`Tabela de tags: ${error.message}`);
            process.exitCode = EXIT.ARGUMENT;
            return;
        }
    }

    const transport = args.udp
        ? new UdpTransport(args.ip, args.port, args.timeout)
        : new TcpTransport(args.ip, args.port, args.timeout);
    const client = new BCM2Client(transport, {
        retries: args.retries,
        strictCharReadLength: args.strictCharLen,
        debug: args.debug,
        writesAllowed: args.write && !args.dryRun,
    });

    const emit = (envelope) => {
        if (args.json) {
            console.log(JSON.stringify(envelope));
        }
    };

    const emitError = (error, exitCode) => {
        const envelopeError = {
            code: classifyError(error),
            message: redactMessage(args, error.message),
        };
        if (error instanceof BCM2ProtocolError && error.statusCode !== null) {
            envelopeError.status_code = error.statusCode;
        }
        if (args.json) {
            emit(buildEnvelope(args, false, [], envelopeError));
        } else if (error instanceof BCM2WriteDeniedError) {
            console.error(`Escrita negada: ${redactMessage(args, error.message)}`);
        } else if (error instanceof BCM2Error) {
            console.error(`Erro BCM2: ${redactMessage(args, error.message)}`);
        } else if (error instanceof RangeError || error instanceof TypeError) {
            console.error(`Parâmetro inválido: ${error.message}`);
        } else {
            console.error(`Erro de rede/socket: ${redactMessage(args, error.message)}`);
        }
        process.exitCode = exitCode;
    };

    let stopping = false;
    const onSigint = () => {
        stopping = true;
    };
    process.on("SIGINT", onSigint);

    if (!args.json && !args.dryRun) {
        const protocol = args.udp ? "UDP" : "TCP";
        console.log(
            `Conectando em ${args.ip}:${args.port} (${protocol}), CLP ID=${args.id}...`,
        );
    }

    let connected = false;
    try {
        if (!args.write && args.type === "clock") {
            throw new RangeError("--type clock só pode ser usado com --write.");
        }

        const values = args.write ? parseValues(args.values) : [];
        if (args.write) {
            validateValues(args.type, values);
            enforceTagPolicy(args, values);
        }

        if (args.dryRun) {
            const record = await writeRecord(
                null,
                args.id,
                args.type,
                args.addr,
                values,
                { dryRun: true },
            );
            if (args.json) {
                emit(buildEnvelope(args, true, [record]));
            } else {
                printWriteResult(record);
                console.log("[DryRun] Nada foi enviado ao CLP.");
            }
            return;
        }

        await client.open();
        connected = true;

        if (args.write) {
            const result = await writeRecord(client, args.id, args.type, args.addr, values);
            let verification = null;
            let ok = true;
            if (args.verify) {
                verification = await verifyWrite(client, args.id, result);
                if (verification.checked) {
                    result.verified = verification.ok === true;
                    if (verification.ok === false) {
                        ok = false;
                    }
                }
            }
            const results = [result];
            if (verification && verification.checked && verification.ok === false) {
                const envelope = buildEnvelope(args, false, results, {
                    code: "VERIFY_MISMATCH",
                    message: "Leitura de conferência divergiu do valor escrito",
                    verification,
                });
                if (args.json) {
                    emit(envelope);
                } else {
                    printWriteResult(result);
                    console.error(
                        `[Verify] DIVERGÊNCIA: esperado ${JSON.stringify(verification.expected)}, `
                        + `lido ${JSON.stringify(verification.actual)}`,
                    );
                }
                process.exitCode = EXIT.BCM2;
                return;
            }
            if (args.json) {
                emit(buildEnvelope(args, ok, results));
            } else {
                printWriteResult(result);
                if (verification && verification.checked) {
                    console.log("[Verify] Leitura de conferência OK.");
                }
            }
            return;
        }

        const reads = args.addr === null
            ? DEFAULT_READS
            : [{ type: args.type, addr: args.addr, count: args.count }];

        while (!stopping) {
            try {
                if (!connected) {
                    await client.open();
                    connected = true;
                }
                const results = [];
                for (const read of reads) {
                    results.push(
                        await readRecord(client, args.id, read.type, read.addr, read.count),
                    );
                }
                if (args.json) {
                    emit(buildEnvelope(args, true, results));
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
            } catch (error) {
                // Em modo contínuo, falhas de comunicação não encerram o monitoramento.
                if (args.loop <= 0 || error instanceof RangeError) {
                    throw error;
                }
                emitError(error, EXIT.BCM2);
                process.exitCode = 0;
                await client.close().catch(() => {});
                connected = false;
                if (!args.json) {
                    console.error(`[Loop] Falha; nova tentativa em ${args.loop}s...`);
                }
            }
            if (!stopping && args.loop > 0) {
                await sleep(args.loop);
            }
        }
    } catch (error) {
        if (error instanceof BCM2WriteDeniedError) {
            emitError(error, EXIT.WRITE_DENIED);
        } else if (error instanceof BCM2Error) {
            emitError(error, EXIT.BCM2);
        } else if (error instanceof RangeError || error instanceof TypeError) {
            emitError(error, EXIT.ARGUMENT);
        } else {
            emitError(error, EXIT.SOCKET);
        }
    } finally {
        process.removeListener("SIGINT", onSigint);
        await client.close().catch(() => {});
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`Erro não tratado: ${error && error.message}`);
        process.exitCode = EXIT.BCM2;
    });
}

module.exports = {
    EXIT,
    SCHEMA_VERSION,
    TYPE_INFO,
    parseArgs,
    parseValues,
    parseAddress,
    parseInteger,
    validateRange,
    validateValues,
    loadTagTable,
    applyTag,
    enforceTagPolicy,
    readRecord,
    writeRecord,
    verifyWrite,
    buildEnvelope,
    classifyError,
    main,
};
