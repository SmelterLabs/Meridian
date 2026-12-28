/**
 * The review tools as a Model Context Protocol server over stdio, for the CLIs that take their tools that way.
 * The CLI starts it with the task's copy as its only argument: `node mcp-server.js <folder>`.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { LOOK_ONLY_SERVER, LOOK_ONLY_TOOLS, MAX_ANSWER_CHARS, runLookOnlyTool } from "./tools.js";
export function serveLookOnlyTools(folder, input, output) {
    const send = (message) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    createInterface({ input }).on("line", (line) => {
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            return;
        }
        const { id, method, params } = message ?? {};
        if (id === undefined || id === null)
            return;
        if (method === "initialize") {
            const asked = params?.protocolVersion;
            send({ id, result: { protocolVersion: typeof asked === "string" ? asked : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: LOOK_ONLY_SERVER, version: "1" } } });
        }
        else if (method === "ping") {
            send({ id, result: {} });
        }
        else if (method === "tools/list") {
            // Claude Code keeps an answer it finds long in a file, which a reviewer cannot open, unless the tool says
            // how long its answers may be.
            send({ id, result: { tools: LOOK_ONLY_TOOLS.map(({ name, description, inputSchema }) => ({
                        name, description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false }, _meta: { "anthropic/maxResultSizeChars": MAX_ANSWER_CHARS },
                    })) } });
        }
        else if (method === "tools/call") {
            void runLookOnlyTool(folder, String(params?.name ?? ""), params?.arguments).then(({ text, failed }) => send({ id, result: { content: [{ type: "text", text }], isError: failed } }));
        }
        else {
            send({ id, error: { code: -32601, message: "Not supported." } });
        }
    });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2]) {
    serveLookOnlyTools(process.argv[2], process.stdin, process.stdout);
}
//# sourceMappingURL=mcp-server.js.map