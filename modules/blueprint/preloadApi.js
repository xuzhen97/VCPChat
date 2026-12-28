'use strict';

// 蓝图工作台（modules/blueprint）的 preload API（由 preloads/core/registry.js 自动收集；停用或删掉目录后不暴露）。
// 主进程：modules/blueprint/index.js
const { invoke, on } = require('../../preloads/core/define');

module.exports = {
    handlers: ['modules/blueprint/index.js'],
    roles: ['chat'],
    api: {
        // 主窗口用：打开（或切到）蓝图工作台独立窗口。
        blueprintOpen: invoke('blueprint:open'),
        // 主窗口与蓝图窗口用：读取模块基础状态。
        blueprintGetStatus: invoke('blueprint:status').roles('chat', 'utility'),
        // 蓝图窗口用（S0.3）：复用 VCPChat 工作区与 Agent，管理工作区内的多次蓝图工作与控制话题。
        blueprintListWorkspaces: invoke('blueprint:workspaces-list').roles('utility'),
        blueprintListAgents: invoke('blueprint:agents-list').roles('utility'),
        blueprintListModels: invoke('blueprint:models-list', 'options').roles('utility'),
        blueprintListWorks: invoke('blueprint:works-list', 'workspaceId').roles('utility'),
        blueprintListRecentWorks: invoke('blueprint:works-recent').roles('utility'),
        blueprintGetActiveWork: invoke('blueprint:work-get-active').roles('utility'),
        blueprintCreateWork: invoke('blueprint:work-create', 'payload').roles('utility'),
        blueprintOpenWork: invoke('blueprint:work-open', 'payload').roles('utility'),
        blueprintUpdateControlTopic: invoke('blueprint:work-update-control', 'payload').roles('utility'),
        // 蓝图窗口用（S0.4）：创建内部节点（Agent + 独立 Topic）与只读读取节点话题历史。
        blueprintCreateNode: invoke('blueprint:node-create', 'payload').roles('utility'),
        blueprintGetNodeHistory: invoke('blueprint:node-history', 'payload').roles('utility'),
        // 蓝图窗口用（S0.6 / S1.2）：节点执行闭环、拓扑管理（删子树/移动/并发上限）与实时事件订阅。
        blueprintStartNode: invoke('blueprint:node-start', 'payload').roles('utility'),
        blueprintPauseNode: invoke('blueprint:node-pause', 'payload').roles('utility'),
        blueprintResumeNode: invoke('blueprint:node-resume', 'payload').roles('utility'),
        blueprintCompleteNode: invoke('blueprint:node-complete', 'payload').roles('utility'),
        blueprintReopenNode: invoke('blueprint:node-reopen', 'payload').roles('utility'),
        blueprintDeleteNode: invoke('blueprint:node-delete', 'payload').roles('utility'),
        blueprintMoveNode: invoke('blueprint:node-move', 'payload').roles('utility'),
        blueprintUpdateNodeModel: invoke('blueprint:node-model', 'payload').roles('utility'),
        blueprintUpdateNodeDescription: invoke('blueprint:node-description', 'payload').roles('utility'),
        blueprintUpdateSettings: invoke('blueprint:work-settings', 'payload').roles('utility'),
        // 蓝图窗口用（S3.3）：节点级单路 Flowlock 开关（agentId 级单例，外部 CLI 节点禁止）。
        blueprintSetNodeFlowlock: invoke('blueprint:node-flowlock', 'payload').roles('utility'),
        // 蓝图窗口用（N13）：查询主窗口 Flowlock 运行态（占用/等待回显）。
        blueprintFlowlockStatus: invoke('blueprint:flowlock-status', 'payload').roles('utility'),
        // 蓝图窗口用（S1.3）：工作级制品登记表、节点输入制品绑定与工作区安全选文件
        blueprintArtifactPublish: invoke('blueprint:artifact-publish', 'payload').roles('utility'),
        blueprintArtifactBindInputs: invoke('blueprint:artifact-bind-inputs', 'payload').roles('utility'),
        blueprintArtifactStatus: invoke('blueprint:artifact-status', 'payload').roles('utility'),
        blueprintArtifactRemove: invoke('blueprint:artifact-remove', 'payload').roles('utility'),
        blueprintArtifactPickFile: invoke('blueprint:artifact-pick-file', 'payload').roles('utility'),
        blueprintListWorkspaceFiles: invoke('blueprint:workspace-files-list', 'payload').roles('utility'),
        blueprintReadWorkspaceFile: invoke('blueprint:workspace-file-read', 'payload').roles('utility'),
        blueprintRevealWorkspaceFile: invoke('blueprint:workspace-reveal-file', 'payload').roles('utility'),
        blueprintOpenWorkspaceFile: invoke('blueprint:workspace-open-file', 'payload').roles('utility'),
        blueprintCopyWorkspaceImage: invoke('blueprint:workspace-copy-image', 'payload').roles('utility'),
        // 蓝图窗口用（S1.4）：节点间点对点纸条问答
        blueprintNoteSend: invoke('blueprint:note-send', 'payload').roles('utility'),
        // 蓝图窗口用（S1.5）：收件箱答复与关键制品审批门放行/驳回
        blueprintInboxResolve: invoke('blueprint:inbox-resolve', 'payload').roles('utility'),
        blueprintInboxStatus: invoke('blueprint:inbox-status', 'payload').roles('utility'),
        // 蓝图窗口用（S1.6）：确认核销节点版本过期标记
        blueprintNodeAckStale: invoke('blueprint:node-ack-stale', 'payload').roles('utility'),
        // 蓝图窗口用（S1.7）：分工方案确认建节点 / 忽略，以及在 VCPChat 主窗口打开节点对应话题
        blueprintNodeOpenInChat: invoke('blueprint:node-open-in-chat', 'payload').roles('utility'),
        blueprintNodePin: invoke('blueprint:node-pin', 'payload').roles('utility'),
        blueprintCreateNodeVersion: invoke('blueprint:node-version-create', 'payload').roles('utility'),
        blueprintSwitchNodeVersion: invoke('blueprint:node-version-switch', 'payload').roles('utility'),
        blueprintListSnapshots: invoke('blueprint:snapshots-list', 'payload').roles('utility'),
        blueprintCaptureSnapshot: invoke('blueprint:snapshot-capture', 'payload').roles('utility'),
        blueprintProposalApply: invoke('blueprint:proposal-apply', 'payload').roles('utility'),
        blueprintProposalUpdate: invoke('blueprint:proposal-update', 'payload').roles('utility'),
        blueprintProposalDismiss: invoke('blueprint:proposal-dismiss', 'payload').roles('utility'),
        // 蓝图窗口用（S2.2）：agy 外部执行器可用性探测、模型列表与作业查询
        blueprintProbeExternalCli: invoke('blueprint:external-probe', 'payload').roles('utility'),
        blueprintListExternalModels: invoke('blueprint:external-models', 'payload').roles('utility'),
        blueprintQueryExternalJob: invoke('blueprint:external-job-query', 'payload').roles('utility'),
        blueprintPrepareNodeIsolation: invoke('blueprint:node-isolation-prepare', 'payload').roles('utility'),
        blueprintGetNodeIsolationStatus: invoke('blueprint:node-isolation-status', 'payload').roles('utility'),
        blueprintMergeNodeIsolation: invoke('blueprint:node-isolation-merge', 'payload').roles('utility'),
        blueprintCleanupNodeIsolation: invoke('blueprint:node-isolation-cleanup', 'payload').roles('utility'),
        // 蓝图窗口用（S2.4）：大师卡、技能包与工作模板管理及按需注入
        blueprintListPacks: invoke('blueprint:packs-list', 'payload').roles('utility'),
        blueprintSavePack: invoke('blueprint:pack-save', 'payload').roles('utility'),
        blueprintImportPack: invoke('blueprint:pack-import', 'payload').roles('utility'),
        blueprintDeletePack: invoke('blueprint:pack-delete', 'payload').roles('utility'),
        blueprintSaveWorkTemplate: invoke('blueprint:pack-save-work-template', 'payload').roles('utility'),
        blueprintUpdateNodePacks: invoke('blueprint:node-packs-update', 'payload').roles('utility'),
        blueprintApplyTemplate: invoke('blueprint:template-apply', 'payload').roles('utility'),
        // 蓝图窗口用（S1.2d）：模块自有附件/图片选择、拖拽、粘贴、base64 与原消息读取通道（严守模块边界，不修改老模块 preload）
        blueprintSelectAttachments: invoke('blueprint:attachments-select', 'payload').roles('utility'),
        blueprintDropAttachments: invoke('blueprint:attachments-drop', 'payload').roles('utility'),
        blueprintPasteAttachment: invoke('blueprint:attachments-paste', 'payload').roles('utility'),
        blueprintGetFileAsBase64: invoke('blueprint:get-file-base64', 'filePath').roles('utility'),
        blueprintGetOriginalMessageContent: invoke('blueprint:get-original-message', 'payload').roles('utility'),
        blueprintOpenExternalUrl: invoke('blueprint:open-external-url', 'payload').roles('utility'),
        blueprintMarkTopicRead: invoke('blueprint:mark-topic-read', 'payload').roles('chat', 'utility'),
        // 主窗口/嵌入视图发送节点话题消息前，取该节点的提示词追加与模型覆盖（交给聊天核心 submit options）
        blueprintNodeRequestOptions: invoke('blueprint:node-request-options', 'payload').roles('chat', 'utility'),
        onBlueprintEvent: on('blueprint:event').roles('utility'),
        // 主窗口桥接用（S1.2e）：在模块内部代理 topicAdmission / interruptVcpRequest，零修改 main.js
        blueprintMainBridgeReady: invoke('blueprint:main-bridge-ready').roles('chat'),
        blueprintMainBridgeReply: invoke('blueprint:main-bridge-reply', 'requestId', 'result').roles('chat'),
        onBlueprintMainBridgeCommand: on('blueprint:main-bridge-command').roles('chat'),
        // 路线 A 嵌入真身（main.html?embed=blueprint）：蓝图窗口同步矩形与话题、嵌入视图就绪与切话题
        blueprintEmbedSync: invoke('blueprint:embed-sync', 'payload').roles('utility'),
        blueprintEmbedInsertText: invoke('blueprint:embed-insert-text', 'payload').roles('utility'),
        blueprintEmbedReady: invoke('blueprint:embed-ready').roles('chat'),
        onBlueprintEmbedSwitchTopic: on('blueprint:embed-switch-topic').roles('chat'),
        onBlueprintEmbedStreamEvent: on('blueprint:embed-stream-event').roles('chat'),
        onBlueprintEmbedInsertText: on('blueprint:embed-insert-text').roles('chat'),
    },
};
