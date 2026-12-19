'use strict';

/**
 * BlueprintController 分布式服务插件（S3.2）
 *
 * 运行在 VCPDistributedServer（hybridservice / direct）内，通过主进程共享桥接器
 * `Symbol.for('vcpchat.blueprint.controllerBridge')` 调用 Blueprint Feature 的工作状态与调度能力。
 */

const BRIDGE_SYMBOL = Symbol.for('vcpchat.blueprint.controllerBridge');

let injectedBridge = null;

function resolveBridge() {
    if (injectedBridge && typeof injectedBridge.executeToolCommand === 'function') {
        return injectedBridge;
    }
    const globalBridge = globalThis[BRIDGE_SYMBOL];
    if (globalBridge && typeof globalBridge.executeToolCommand === 'function') {
        return globalBridge;
    }
    return null;
}

async function initialize({ services = {} } = {}) {
    if (services?.blueprintControllerBridge && typeof services.blueprintControllerBridge.executeToolCommand === 'function') {
        injectedBridge = services.blueprintControllerBridge;
    } else {
        injectedBridge = null;
    }
}

async function processToolCall(args = {}, executionContext = {}) {
    const command = typeof args?.command === 'string' && args.command.trim()
        ? args.command.trim()
        : (typeof args?.cmd === 'string' ? args.cmd.trim() : '');
    if (!command) {
        return {
            status: 'error',
            error: 'BlueprintController 缺少 command 参数。支持：GetWorkStatus、ListNodes、GetArtifact、PublishArtifact、SendNote、ReplyNote、AskUser、ProposeNodes。',
        };
    }

    const bridge = resolveBridge();
    if (!bridge || (typeof bridge.isReady === 'function' && !bridge.isReady())) {
        return {
            status: 'error',
            error: '蓝图工作台宿主（Blueprint Feature）尚未就绪或未启用，无法执行 BlueprintController 工具命令。',
        };
    }

    return bridge.executeToolCommand(command, args || {}, executionContext || {});
}

module.exports = {
    BRIDGE_SYMBOL,
    initialize,
    processToolCall,
};
