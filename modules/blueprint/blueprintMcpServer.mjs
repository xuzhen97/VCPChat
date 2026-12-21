// M4 外部 Agent 统一 stdio MCP 桥（CC BY-NC-SA 4.0 原创实现）：
// - 以标准 MCP JSON-RPC 2.0（initialize / tools/list / tools/call）暴露 BlueprintController 协作能力
// - 既可作为外部 CLI 的 stdio MCP Server 独立运行（通过 BLUEPRINT_MCP_URL + BLUEPRINT_MCP_TOKEN 回连宿主），
//   也可直接导入 handleMcpMessage 进行进程内单测。

import readline from 'node:readline';

export const MCP_TOOLS = Object.freeze([
    {
        name: 'blueprint_get_work_status',
        command: 'GetWorkStatus',
        description: '查询当前蓝图工作的整体态势、节点状态、收件箱与分工提案摘要。',
        inputSchema: { type: 'object', properties: { work_id: { type: 'string' } } },
    },
    {
        name: 'blueprint_list_nodes',
        command: 'ListNodes',
        description: '列出当前蓝图工作内的所有节点及其编号、状态与职责。',
        inputSchema: { type: 'object', properties: { work_id: { type: 'string' } } },
    },
    {
        name: 'blueprint_get_artifact',
        command: 'GetArtifact',
        description: '读取指定制品的元数据及可选正文内容。',
        inputSchema: {
            type: 'object',
            properties: {
                artifact_id: { type: 'string' },
                read_content: { type: 'boolean' },
            },
            required: ['artifact_id'],
        },
    },
    {
        name: 'blueprint_propose_nodes',
        command: 'ProposeNodes',
        description: '向用户提交分工建议方案（用户确认后才会创建节点，不会自动开工）。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string' },
                summary: { type: 'string' },
                nodes: { type: 'array', items: { type: 'object' } },
            },
            required: ['nodes'],
        },
    },
    {
        name: 'blueprint_send_note',
        command: 'SendNote',
        description: '向其他节点发送点对点纸条（最多 2000 字），可选等待回执。',
        inputSchema: {
            type: 'object',
            properties: {
                to_node: { type: 'string' },
                content: { type: 'string' },
                want_reply: { type: 'boolean' },
                wake_sender: { type: 'boolean' },
            },
            required: ['to_node', 'content'],
        },
    },
    {
        name: 'blueprint_reply_note',
        command: 'ReplyNote',
        description: '回复寄给本节点的待回执纸条。',
        inputSchema: {
            type: 'object',
            properties: {
                note_id: { type: 'string' },
                reply: { type: 'string' },
            },
            required: ['note_id', 'reply'],
        },
    },
    {
        name: 'blueprint_publish_artifact',
        command: 'PublishArtifact',
        description: '登记或升级本节点产出的工作区文件制品。',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                path: { type: 'string' },
                kind: { type: 'string' },
                summary: { type: 'string' },
            },
            required: ['name', 'path'],
        },
    },
    {
        name: 'blueprint_ask_user',
        command: 'AskUser',
        description: '向用户收件箱提交需要拍板或审批的问题。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string' },
                question: { type: 'string' },
                options: { type: 'array', items: { type: 'string' } },
            },
            required: ['title', 'question'],
        },
    },
    {
        name: 'blueprint_submit_completion',
        command: 'SubmitCompletion',
        description: '提交节点交卷验收请求，节点将进入待确认状态。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string' },
                summary: { type: 'string' },
            },
            required: ['summary'],
        },
    },
]);

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));

export async function handleMcpMessage(msg, invokeCommand) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    if (method === 'notifications/initialized') return null;

    if (method === 'initialize') {
        return {
            jsonrpc: '2.0',
            id,
            result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'vcpchat-blueprint-mcp', version: '1.0.0' },
            },
        };
    }

    if (method === 'tools/list') {
        return {
            jsonrpc: '2.0',
            id,
            result: {
                tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({
                    name,
                    description,
                    inputSchema,
                })),
            },
        };
    }

    if (method === 'tools/call') {
        const toolName = params?.name || '';
        const spec = TOOL_BY_NAME.get(toolName);
        if (!spec) {
            return {
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Unknown Blueprint MCP tool: ${toolName}` },
            };
        }
        try {
            const res = await invokeCommand(spec.command, params?.arguments || {});
            const text = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text }],
                    isError: Boolean(res && res.success === false),
                },
            };
        } catch (err) {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text: String(err?.message || err) }],
                    isError: true,
                },
            };
        }
    }

    if (id === undefined) return null;
    return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
    };
}

async function defaultHttpInvoker(command, args) {
    const url = process.env.BLUEPRINT_MCP_URL || '';
    const token = process.env.BLUEPRINT_MCP_TOKEN || '';
    if (!url) throw new Error('BLUEPRINT_MCP_URL is not configured');
    const resp = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
            command,
            args,
            workId: process.env.BLUEPRINT_WORK_ID || '',
            nodeId: process.env.BLUEPRINT_NODE_ID || '',
        }),
    });
    return resp.json();
}

const isDirectEntry = Boolean(process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/')));
if (isDirectEntry) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const msg = JSON.parse(trimmed);
            const reply = await handleMcpMessage(msg, defaultHttpInvoker);
            if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
        } catch (err) {
            process.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: String(err?.message || err) },
            })}\n`);
        }
    });
}
