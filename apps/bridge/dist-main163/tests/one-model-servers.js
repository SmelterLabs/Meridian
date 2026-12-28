/**
 * Fake one-model servers and a fake command runner for the start and stop
 * command tests. A server listens on a fixed loopback port and answers the
 * model list with exactly one model, as a plain llama.cpp `llama-server` does;
 * the runner brings servers up and down as invented commands say.
 */
import { createServer } from "node:http";
export class OneModelServer {
    port;
    server = null;
    model = null;
    constructor(port) {
        this.port = port;
    }
    get base() {
        return `http://127.0.0.1:${this.port}/v1`;
    }
    /** Starts serving `model` on the port. */
    async up(model) {
        await this.down();
        this.model = model;
        const server = createServer((req, res) => {
            if ((req.url ?? "").split("?")[0] === "/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" })
                    .end(JSON.stringify({ object: "list", data: [{ id: this.model, object: "model", owned_by: "llamacpp" }] }));
            }
            else {
                res.writeHead(404).end();
            }
        });
        await new Promise((resolve) => server.listen(this.port, "127.0.0.1", resolve));
        this.server = server;
    }
    /** Stops listening: the port is closed. */
    async down() {
        const server = this.server;
        this.server = null;
        this.model = null;
        if (!server)
            return;
        await new Promise((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
        });
    }
}
/** A loopback port that nothing listens on now. */
export async function freePort() {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(() => resolve()));
    return port;
}
/** An invented absolute program path, valid on the platform the tests run on. */
export const FAKE_PROGRAM = process.platform === "win32" ? "C:\\Tools\\model-runner.exe" : "/opt/tools/model-runner";
/**
 * A program whose arguments tell the fake runner what to do:
 * - `serve <port> <model>`: bring that port's server up serving the model, and keep running.
 * - `stop <port>`: take that port's server down and exit 0.
 * - `exit <code>`: exit with that code and do nothing else.
 * - `stop-but-keep <port>`: exit 0 and leave the server listening.
 */
export function fakeProgram(...args) {
    return { executable: FAKE_PROGRAM, args };
}
export function fakeRunner(servers, options = {}) {
    const calls = [];
    let kills = 0;
    const server = (port) => {
        const found = servers.find((candidate) => String(candidate.port) === port);
        if (!found)
            throw new Error(`No fake server on port ${port}`);
        return found;
    };
    const later = (work) => new Promise((resolve) => setTimeout(() => void work().then(resolve), options.delayMs ?? 20));
    const run = (program) => {
        calls.push([program.executable, ...program.args].join(" "));
        const [verb, first, second] = program.args;
        let finish;
        const exited = new Promise((resolve) => { finish = resolve; });
        const command = {
            exited,
            kill: async () => {
                kills += 1;
                finish({ code: null });
            },
        };
        if (verb === "serve")
            void later(() => server(first).up(second));
        else if (verb === "stop")
            void later(async () => { await server(first).down(); finish({ code: 0 }); });
        else if (verb === "stop-but-keep")
            void later(async () => finish({ code: 0 }));
        else if (verb === "exit")
            void later(async () => finish({ code: Number(first) }));
        else
            throw new Error(`The fake runner does not know "${verb}"`);
        return command;
    };
    return { run, calls, kills: () => kills };
}
//# sourceMappingURL=one-model-servers.js.map