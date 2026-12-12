#!/usr/bin/env node
"use strict";

/**
 * Gera os fluxos Node-RED das duas linguagens.
 *
 * Correções aplicadas nos fluxos:
 *  - useSpawn: "true" (não usa cmd.exe/shell) em vez de useSpawn: "false".
 *  - Argumentos montados apenas com valores validados (IP numérico, enums e
 *    inteiros dentro de faixa). Nada de texto livre chegando à linha de comando.
 *  - Nó de função nunca copia msg.payload inteiro por cima de msg
 *    (evita sobrescrita de campos e poluição de protótipo).
 *  - Saída de erro (rc) ligada a um switch; nó catch para erros de parse.
 *  - timer compatível com timeout/retries (30 s) em vez de 5 s.
 *  - --redact para não expor IP/porta nos debug nodes.
 *  - IDs prefixados por linguagem: os dois fluxos podem coexistir no Node-RED.
 */

const fs = require("node:fs");
const path = require("node:path");

const RAIZ = path.resolve(__dirname, "..");

function validacaoSrc() {
    return `
// ---- Validação estrita (não remova: protege contra injeção de argumentos) ----
const entrada = (msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload))
    ? msg.payload
    : {};
const pegar = (chave, padrao) => {
    if (entrada[chave] !== undefined) return entrada[chave];
    if (msg[chave] !== undefined) return msg[chave];
    return padrao;
};
const texto = (valor) => String(valor).trim();
const inteiro = (valor, minimo, maximo) => {
    const t = texto(valor);
    if (!/^-?\\d+$/.test(t)) return null;
    const n = Number(t);
    return (Number.isInteger(n) && n >= minimo && n <= maximo) ? n : null;
};

const ip = texto(pegar("ip", "10.128.19.233"));
if (!/^(?:\\d{1,3}\\.){3}\\d{1,3}$/.test(ip) || ip.split(".").some((p) => Number(p) > 255)) {
    node.warn("IP inválido. Use IPv4 numérico (ex.: 10.128.19.233).");
    return null;
}
const porta = inteiro(pegar("port", 501), 1, 65535);
const id = inteiro(pegar("id", 1), 1, 126);
const protocolo = texto(pegar("protocol", "tcp")).toLowerCase();
if (!["tcp", "udp"].includes(protocolo)) {
    node.warn("protocol deve ser tcp ou udp.");
    return null;
}
const tipos = ["word", "words", "bytes", "char", "port", "eeprom", "isi"];
const tipo = texto(pegar("type", "words"));
if (!tipos.includes(tipo)) {
    node.warn("type inválido.");
    return null;
}
const endereco = texto(pegar("addr", "0x9528"));
if (!/^(?:0x[0-9a-fA-F]{1,4}|\\d{1,5})$/.test(endereco)) {
    node.warn("addr inválido (use decimal ou 0x...).");
    return null;
}
const addrNum = endereco.toLowerCase().startsWith("0x")
    ? parseInt(endereco.slice(2), 16)
    : parseInt(endereco, 10);
if (!Number.isInteger(addrNum) || addrNum < 0 || addrNum > 65535 || (tipo === "port" && addrNum > 255)) {
    node.warn("addr fora da faixa permitida.");
    return null;
}
const maxCount = { words: 124, bytes: 248, eeprom: 248, isi: 248 }[tipo] || 1;
const count = inteiro(pegar("count", tipo === "words" ? 4 : 1), 1, maxCount);
const timeout = Number(texto(pegar("timeout", 2)));
const retries = inteiro(pegar("retries", 2), 0, 10);
if (porta === null || id === null || count === null || retries === null
    || !Number.isFinite(timeout) || timeout < 0.1 || timeout > 60) {
    node.warn("port/id/count/timeout/retries inválidos.");
    return null;
}
const argsBase = [
    "--ip", ip, "--port", String(porta), "--id", String(id),
    "--type", tipo, "--addr", endereco, "--count", String(count),
    "--timeout", String(timeout), "--retries", String(retries),
    "--json", "--redact",
];
if (protocolo === "udp") {
    argsBase.push("--udp");
}
`;
}

function valoresSrc() {
    return `
// ---- Valores de escrita (somente inteiros, sem sinal) ----
const brutos = (entrada.values !== undefined)
    ? entrada.values
    : (msg.values !== undefined ? msg.values : (typeof msg.payload === "object" ? undefined : msg.payload));
if (brutos === undefined || brutos === null || (Array.isArray(brutos) && brutos.length === 0)) {
    node.warn("Informe o(s) valor(es) em msg.values ou msg.payload.");
    return null;
}
const lista = (Array.isArray(brutos) ? brutos : [brutos]).map(texto);
if (lista.length > maxCount) {
    node.warn("Quantidade de valores acima do limite para o tipo " + tipo + ".");
    return null;
}
const maxValor = (tipo === "words" || tipo === "word") ? 65535 : 255;
const valores = [];
for (const item of lista) {
    if (!/^(?:0x[0-9a-fA-F]+|\\d{1,5})$/.test(item)) {
        node.warn("Valor inválido: " + item);
        return null;
    }
    const numero = item.toLowerCase().startsWith("0x")
        ? parseInt(item.slice(2), 16)
        : parseInt(item, 10);
    if (!Number.isInteger(numero) || numero < 0 || numero > maxValor) {
        node.warn("Valor fora de 0.." + maxValor + ": " + item);
        return null;
    }
    valores.push(String(numero));
}
`;
}

function buildFlow({ prefixo, linguagem, rotulo, comando }) {
    const id = (sufixo) => `${prefixo}_${sufixo}`;
    const z = id("tab");
    const base = { z };

    const nodes = [
        {
            id: z,
            type: "tab",
            label: `CLP BCM2 (${rotulo})`,
            disabled: false,
            info: `Fluxo de integração com o CLP BCM via ${linguagem}. `
                + "Os argumentos são validados no nó de função antes de chegar ao exec (spawn sem shell).",
        },
        {
            id: id("comentario"),
            type: "comment",
            ...base,
            name: "Ajuste o caminho do executável/script antes do deploy",
            info: [
                "Importar via Menu -> Import -> Select a file to import.",
                "",
                "Comando configurado:",
                comando,
                "",
                "Se o Node-RED estiver em outro computador, ajuste o caminho absoluto do script.",
                "O nó exec usa useSpawn=true (sem shell). Ainda assim, NUNCA ligue um inject/HTTP-in",
                "diretamente ao exec: passe sempre pelo nó de validação.",
                "",
                "Parâmetros aceitos no msg (ou em msg.payload como objeto):",
                "ip, port, id, protocol (tcp/udp), type, addr, count, values, timeout, retries.",
                "",
                "O fluxo envia --redact: os debug nodes não mostram IP/porta.",
            ].join("\n"),
            x: 500,
            y: 40,
            wires: [],
        },
        {
            id: id("catch"),
            type: "catch",
            ...base,
            name: "Erro não tratado",
            scope: [],
            uncaught: true,
            x: 320,
            y: 620,
            wires: [[id("debug_catch")]],
        },
        {
            id: id("debug_catch"),
            type: "debug",
            ...base,
            name: "Erro no fluxo (catch)",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 540,
            y: 620,
            wires: [],
        },

        /* ------------------------------ leitura ------------------------------ */
        {
            id: id("inj_read"),
            type: "inject",
            ...base,
            name: "Ler 0x9528 (4 Words)",
            props: [{ p: "payload" }],
            repeat: "",
            crontab: "",
            once: false,
            onceDelay: 0.1,
            topic: "",
            payload: "",
            payloadType: "date",
            x: 170,
            y: 120,
            wires: [[id("fn_read")]],
        },
        {
            id: id("fn_read"),
            type: "function",
            ...base,
            name: "Validar + montar leitura",
            func: `${validacaoSrc()}
msg.payload = argsBase.join(" ");
return msg;`,
            outputs: 1,
            timeout: 0,
            noerr: 0,
            initialize: "",
            finalize: "",
            libs: [],
            x: 430,
            y: 120,
            wires: [[id("exec_read")]],
        },
        {
            id: id("exec_read"),
            type: "exec",
            ...base,
            command: comando,
            addpay: "payload",
            append: "",
            useSpawn: "true",
            timer: "30",
            winHide: true,
            oldrc: false,
            name: `${linguagem} (Leitura)`,
            x: 700,
            y: 120,
            wires: [
                [id("json_read")],
                [id("debug_read_stderr")],
                [id("sw_read_rc")],
            ],
        },
        {
            id: id("json_read"),
            type: "json",
            ...base,
            name: "Parse JSON",
            property: "payload",
            action: "obj",
            pretty: false,
            x: 900,
            y: 100,
            wires: [[id("sw_read_ok")]],
        },
        {
            id: id("sw_read_ok"),
            type: "switch",
            ...base,
            name: "ok == true?",
            property: "payload.ok",
            propertyType: "msg",
            rules: [{ t: "true" }, { t: "else" }],
            checkall: true,
            repair: false,
            outputs: 2,
            x: 1080,
            y: 100,
            wires: [[id("fn_read_extract")], [id("debug_read_error")]],
        },
        {
            id: id("fn_read_extract"),
            type: "function",
            ...base,
            name: "Extrair valores",
            func: "if (!msg.payload || !Array.isArray(msg.payload.results) || msg.payload.results.length === 0) {\n"
                + "    node.warn(\"Resposta sem results.\");\n"
                + "    return null;\n"
                + "}\n"
                + "msg.raw = msg.payload;\n"
                + "msg.payload = msg.payload.results[0].values;\n"
                + "return msg;",
            outputs: 1,
            timeout: 0,
            noerr: 0,
            initialize: "",
            finalize: "",
            libs: [],
            x: 1280,
            y: 80,
            wires: [[id("debug_read_values")]],
        },
        {
            id: id("debug_read_values"),
            type: "debug",
            ...base,
            name: "Valores Lidos",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1480,
            y: 80,
            wires: [],
        },
        {
            id: id("debug_read_error"),
            type: "debug",
            ...base,
            name: "Erro Leitura CLP",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload.error",
            targetType: "msg",
            x: 1290,
            y: 140,
            wires: [],
        },
        {
            id: id("debug_read_stderr"),
            type: "debug",
            ...base,
            name: "Stderr Leitura",
            active: false,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 910,
            y: 160,
            wires: [],
        },
        {
            id: id("sw_read_rc"),
            type: "switch",
            ...base,
            name: "exit code",
            property: "payload",
            propertyType: "msg",
            rules: [{ t: "eq", v: "0" }, { t: "else" }],
            checkall: false,
            repair: false,
            outputs: 2,
            x: 900,
            y: 200,
            wires: [[id("debug_read_rc_ok")], [id("debug_read_rc_err")]],
        },
        {
            id: id("debug_read_rc_ok"),
            type: "debug",
            ...base,
            name: "Leitura rc=0",
            active: false,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1110,
            y: 190,
            wires: [],
        },
        {
            id: id("debug_read_rc_err"),
            type: "debug",
            ...base,
            name: "Leitura rc != 0",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1110,
            y: 230,
            wires: [],
        },

        /* ------------------------------ escrita ------------------------------ */
        {
            id: id("inj_write"),
            type: "inject",
            ...base,
            name: "Escrever 500 em 0x9528",
            props: [{ p: "payload" }],
            repeat: "",
            crontab: "",
            once: false,
            onceDelay: 0.1,
            topic: "",
            payload: "500",
            payloadType: "num",
            x: 170,
            y: 300,
            wires: [[id("fn_write")]],
        },
        {
            id: id("fn_write"),
            type: "function",
            ...base,
            name: "Validar + montar escrita",
            func: `${validacaoSrc()}${valoresSrc()}
argsBase.push("--write", "--values", valores.join(" "));
msg.payload = argsBase.join(" ");
return msg;`,
            outputs: 1,
            timeout: 0,
            noerr: 0,
            initialize: "",
            finalize: "",
            libs: [],
            x: 430,
            y: 300,
            wires: [[id("exec_write")]],
        },
        {
            id: id("exec_write"),
            type: "exec",
            ...base,
            command: comando,
            addpay: "payload",
            append: "",
            useSpawn: "true",
            timer: "30",
            winHide: true,
            oldrc: false,
            name: `${linguagem} (Escrita)`,
            x: 700,
            y: 300,
            wires: [
                [id("json_write")],
                [id("debug_write_stderr")],
                [id("sw_write_rc")],
            ],
        },
        {
            id: id("json_write"),
            type: "json",
            ...base,
            name: "Parse JSON",
            property: "payload",
            action: "obj",
            pretty: false,
            x: 900,
            y: 280,
            wires: [[id("sw_write_ok")]],
        },
        {
            id: id("sw_write_ok"),
            type: "switch",
            ...base,
            name: "ok == true?",
            property: "payload.ok",
            propertyType: "msg",
            rules: [{ t: "true" }, { t: "else" }],
            checkall: true,
            repair: false,
            outputs: 2,
            x: 1080,
            y: 280,
            wires: [[id("debug_write_ok")], [id("debug_write_error")]],
        },
        {
            id: id("debug_write_ok"),
            type: "debug",
            ...base,
            name: "Escrita OK",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload.results[0]",
            targetType: "msg",
            x: 1290,
            y: 260,
            wires: [],
        },
        {
            id: id("debug_write_error"),
            type: "debug",
            ...base,
            name: "Erro Escrita CLP",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload.error",
            targetType: "msg",
            x: 1290,
            y: 320,
            wires: [],
        },
        {
            id: id("debug_write_stderr"),
            type: "debug",
            ...base,
            name: "Stderr Escrita",
            active: false,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 910,
            y: 340,
            wires: [],
        },
        {
            id: id("sw_write_rc"),
            type: "switch",
            ...base,
            name: "exit code",
            property: "payload",
            propertyType: "msg",
            rules: [{ t: "eq", v: "0" }, { t: "else" }],
            checkall: false,
            repair: false,
            outputs: 2,
            x: 900,
            y: 380,
            wires: [[id("debug_write_rc_ok")], [id("debug_write_rc_err")]],
        },
        {
            id: id("debug_write_rc_ok"),
            type: "debug",
            ...base,
            name: "Escrita rc=0",
            active: false,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1110,
            y: 370,
            wires: [],
        },
        {
            id: id("debug_write_rc_err"),
            type: "debug",
            ...base,
            name: "Escrita rc != 0",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1110,
            y: 410,
            wires: [],
        },

        /* ------------------------------- relógio ----------------------------- */
        {
            id: id("inj_clock"),
            type: "inject",
            ...base,
            name: "Sincronizar Relógio CLP",
            props: [{ p: "payload" }],
            repeat: "",
            crontab: "",
            once: false,
            onceDelay: 0.1,
            topic: "",
            payload: "",
            payloadType: "date",
            x: 170,
            y: 480,
            wires: [[id("fn_clock")]],
        },
        {
            id: id("fn_clock"),
            type: "function",
            ...base,
            name: "Validar + montar relógio",
            func: `${validacaoSrc()}
argsBase.push("--write", "--type", "clock");
msg.payload = argsBase.join(" ");
return msg;`,
            outputs: 1,
            timeout: 0,
            noerr: 0,
            initialize: "",
            finalize: "",
            libs: [],
            x: 430,
            y: 480,
            wires: [[id("exec_clock")]],
        },
        {
            id: id("exec_clock"),
            type: "exec",
            ...base,
            command: comando,
            addpay: "payload",
            append: "",
            useSpawn: "true",
            timer: "30",
            winHide: true,
            oldrc: false,
            name: `${linguagem} (Relógio)`,
            x: 700,
            y: 480,
            wires: [
                [id("json_clock")],
                [id("debug_clock_stderr")],
                [id("sw_clock_rc")],
            ],
        },
        {
            id: id("json_clock"),
            type: "json",
            ...base,
            name: "Parse JSON",
            property: "payload",
            action: "obj",
            pretty: false,
            x: 900,
            y: 460,
            wires: [[id("sw_clock_ok")]],
        },
        {
            id: id("sw_clock_ok"),
            type: "switch",
            ...base,
            name: "ok == true?",
            property: "payload.ok",
            propertyType: "msg",
            rules: [{ t: "true" }, { t: "else" }],
            checkall: true,
            repair: false,
            outputs: 2,
            x: 1080,
            y: 460,
            wires: [[id("debug_clock_ok")], [id("debug_clock_error")]],
        },
        {
            id: id("debug_clock_ok"),
            type: "debug",
            ...base,
            name: "Relógio sincronizado",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload.results[0]",
            targetType: "msg",
            x: 1300,
            y: 440,
            wires: [],
        },
        {
            id: id("debug_clock_error"),
            type: "debug",
            ...base,
            name: "Erro Relógio",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload.error",
            targetType: "msg",
            x: 1290,
            y: 500,
            wires: [],
        },
        {
            id: id("debug_clock_stderr"),
            type: "debug",
            ...base,
            name: "Stderr Relógio",
            active: false,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 910,
            y: 520,
            wires: [],
        },
        {
            id: id("sw_clock_rc"),
            type: "switch",
            ...base,
            name: "exit code",
            property: "payload",
            propertyType: "msg",
            rules: [{ t: "eq", v: "0" }, { t: "else" }],
            checkall: false,
            repair: false,
            outputs: 2,
            x: 900,
            y: 560,
            wires: [[], [id("debug_clock_rc_err")]],
        },
        {
            id: id("debug_clock_rc_err"),
            type: "debug",
            ...base,
            name: "Relógio rc != 0",
            active: true,
            tosidebar: true,
            console: false,
            tostatus: false,
            complete: "payload",
            targetType: "msg",
            x: 1110,
            y: 580,
            wires: [],
        },
    ];

    // Checagem de integridade: IDs únicos e fios apontando para nós existentes.
    const ids = new Set(nodes.map((node) => node.id));
    if (ids.size !== nodes.length) {
        throw new Error(`IDs duplicados no fluxo ${linguagem}`);
    }
    for (const node of nodes) {
        const saidas = Array.isArray(node.wires) ? node.wires : [];
        for (const grupo of saidas) {
            for (const destino of grupo) {
                if (!ids.has(destino)) {
                    throw new Error(`Fio para nó inexistente: ${destino}`);
                }
            }
        }
    }
    return nodes;
}

const jsFlow = buildFlow({
    prefixo: "js_bcm2",
    linguagem: "ler_clp.js",
    rotulo: "Node.js",
    comando: "node \"D:\\GitHub\\BCM2_Protocol\\nova_versao\\NodeJs\\ler_clp.js\"",
});

const pyFlow = buildFlow({
    prefixo: "py_bcm2",
    linguagem: "ler_clp.py",
    rotulo: "Python",
    comando: "python \"D:\\GitHub\\BCM2_Protocol\\nova_versao\\Python\\ler_clp.py\"",
});

fs.writeFileSync(
    path.join(RAIZ, "NodeJs", "nodered_bcm2_flow_js.json"),
    `${JSON.stringify(jsFlow, null, 4)}\n`,
    "utf8",
);
fs.writeFileSync(
    path.join(RAIZ, "Python", "nodered_bcm2_flow.json"),
    `${JSON.stringify(pyFlow, null, 4)}\n`,
    "utf8",
);

console.log(`Fluxos gerados: ${jsFlow.length} nós (JS) e ${pyFlow.length} nós (Python).`);
