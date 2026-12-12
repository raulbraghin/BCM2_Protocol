"use strict";

/**
 * Testes dos fluxos Node-RED gerados.
 *
 * Verificam a barreira que impede injeção de argumentos: os nós de função
 * nunca produzem uma linha de comando com texto livre, e o exec usa spawn
 * (sem shell).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function carregarFluxo(arquivo) {
    return JSON.parse(
        fs.readFileSync(path.join(__dirname, "..", arquivo), "utf8"),
    );
}

function carregarBuilder(arquivo, nome) {
    const fluxo = carregarFluxo(arquivo);
    const no = fluxo.find((item) => item.type === "function" && item.name === nome);
    assert.ok(no, `nó de função não encontrado: ${nome}`);
    const avisos = [];
    const fakeNode = { warn: (mensagem) => avisos.push(mensagem) };
    const executar = new Function("msg", "node", no.func);
    return { executar, avisos, node: fakeNode };
}

const FLUXOS = [
    { nome: "Node.js", arquivo: "nodered_bcm2_flow_js.json", leitura: "Validar + montar leitura", escrita: "Validar + montar escrita" },
    { nome: "Python", arquivo: "../Python/nodered_bcm2_flow.json", leitura: "Validar + montar leitura", escrita: "Validar + montar escrita" },
];

for (const fluxo of FLUXOS) {
    test(`${fluxo.nome}: todos os exec usam spawn (sem shell) e timer adequado`, () => {
        const execs = carregarFluxo(fluxo.arquivo).filter((no) => no.type === "exec");
        assert.equal(execs.length, 3);
        for (const exec of execs) {
            assert.equal(exec.useSpawn, "true", exec.name);
            assert.ok(Number(exec.timer) >= 30, `${exec.name} timer=${exec.timer}`);
        }
    });

    test(`${fluxo.nome}: leitura monta args apenas com inteiros/enums`, () => {
        const { executar } = carregarBuilder(fluxo.arquivo, fluxo.leitura);
        const msg = {
            ip: "10.128.19.233",
            port: 501,
            id: 1,
            protocol: "tcp",
            type: "words",
            addr: "0x9528",
            count: 4,
            timeout: 2,
            retries: 2,
        };
        const saida = executar(msg, { warn() {} });
        assert.ok(saida);
        const tokens = saida.payload.split(" ");
        assert.ok(tokens.includes("--redact"));
        assert.ok(tokens.includes("--json"));
        assert.equal(tokens[tokens.length - 1], "--redact");
        assert.ok(saida.payload.startsWith("--ip 10.128.19.233 --port 501 --id 1"));
    });

    test(`${fluxo.nome}: injeção por IP/addr/count/timeout é rejeitada`, () => {
        const { executar, avisos, node } = carregarBuilder(fluxo.arquivo, fluxo.leitura);
        const payloads = [
            { ip: "10.0.0.1 & calc" },
            { ip: "10.0.0.1; whoami" },
            { ip: "10.0.0.1 | nc" },
            { addr: "0x9528 && shutdown" },
            { addr: "0x9528`id`" },
            { count: "4; rm -rf /" },
            { timeout: "2 & calc" },
            { retries: "2 | calc" },
            { protocol: "tcp; calc" },
            { type: "word; calc" },
        ];
        for (const extra of payloads) {
            const msg = { ip: "10.128.19.233", addr: "0x9528", type: "word", ...extra };
            assert.equal(executar(msg, node), null, JSON.stringify(extra));
        }
        assert.ok(avisos.length >= payloads.length);
    });

    test(`${fluxo.nome}: valores de escrita maliciosos/fora de faixa são rejeitados`, () => {
        const { executar } = carregarBuilder(fluxo.arquivo, fluxo.escrita);
        const casos = [
            { values: "500 & calc" },
            { values: ["10 20"] },
            { values: [70000] },
            { values: [-1] },
            { values: ["0x9528; id"] },
            { values: [] },
        ];
        for (const extra of casos) {
            const msg = {
                ip: "10.128.19.233",
                type: "word",
                addr: "0x9528",
                ...extra,
            };
            assert.equal(executar(msg, { warn() {} }), null, JSON.stringify(extra));
        }
    });

    test(`${fluxo.nome}: escrita válida gera args sem aspas/espaços internos`, () => {
        const { executar } = carregarBuilder(fluxo.arquivo, fluxo.escrita);
        const msg = {
            ip: "10.128.19.233",
            type: "word",
            addr: "0x9528",
            values: 500,
        };
        const saida = executar(msg, { warn() {} });
        assert.ok(saida);
        assert.ok(saida.payload.includes("--write --values 500"));
        for (const bruto of saida.payload.split(" ")) {
            assert.ok(
                !/[;"'`&|<>$\\]/.test(bruto),
                `token suspeito na linha de comando: ${bruto}`,
            );
        }
    });

    test(`${fluxo.nome}: payload objeto não sobrescreve campos arbitrários de msg`, () => {
        const { executar } = carregarBuilder(fluxo.arquivo, fluxo.leitura);
        const msg = {
            ip: "10.128.19.233",
            __proto__: { poluido: true },
            payload: { ip: "10.128.19.233", addr: "0x9528", type: "words" },
        };
        const antes = Object.prototype.hasOwnProperty.call(msg, "poluido");
        const saida = executar(msg, { warn() {} });
        assert.ok(saida);
        assert.equal(antes, false);
        assert.equal(Object.prototype.hasOwnProperty.call(msg, "poluido"), false);
    });
}
