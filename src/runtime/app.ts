import { Agent } from '../ai/agent.js';
import { ContextAssembler } from '../ai/context.js';
import { Intelligence, type MediaFetcher } from '../ai/intelligence.js';
import { AnthropicLlm, type LlmClient } from '../ai/llm.js';
import { ApprovalService } from '../approvals/service.js';
import { AuditLog } from '../audit/audit.js';
import type { Config } from '../config/config.js';
import { openDatabase } from '../db/index.js';
import { GroupRepo } from '../groups/groups.js';
import { IngestPipeline } from '../ingest/pipeline.js';
import type { MediaDescriptor } from '../ingest/types.js';
import { createLogger, silentLogger, type Logger } from '../logger.js';
import { MemoryService } from '../memory/memory.js';
import { RetentionService } from '../memory/retention.js';
import { AccessGate } from '../permissions/access.js';
import { PermissionService } from '../permissions/service.js';
import { decrypt, deriveKey } from '../security/crypto.js';
import { ToolRegistry } from '../tools/registry.js';
import { downloadMedia, MAX_MEDIA_BYTES } from '../whatsapp/baileys.js';

export interface AppOptions {
  llm?: LlmClient;
  logger?: Logger;
  download?: (descriptor: MediaDescriptor) => Promise<Buffer>;
}

export type App = ReturnType<typeof createApp>;

export function createApp(config: Config, options: AppOptions = {}) {
  const db = openDatabase(config.databasePath);
  const sessionDb = openDatabase(':memory:');
  const logger = options.logger ?? (config.logLevel === 'silent' ? silentLogger() : createLogger(config.logPath, config.logLevel));
  const audit = new AuditLog(db);
  const permissions = new PermissionService(db, audit, (): MemoryService => memory, config.defaultHistoryLimit);
  const memory = new MemoryService(db, sessionDb, (groupId) => permissions.get(groupId).persistentMemory);
  const gate = new AccessGate(db, permissions);
  const groups = new GroupRepo(db);
  const ingest = new IngestPipeline(db, gate, groups, memory, config.masterSecret);
  const approvals = new ApprovalService(db, gate, audit, config.approvalTtlMinutes, config.autoSendPerHour);
  const context = new ContextAssembler(gate, memory, config.maxContextMessages);
  const retention = new RetentionService(db, permissions, memory, audit, config.retentionDays);
  const llm = options.llm ?? new AnthropicLlm(config);

  const intelligence = new Intelligence(llm, (): Agent => agent, context, memory, gate, groups, audit);
  const tools = new ToolRegistry({
    gate,
    groups,
    memory,
    approvals,
    audit,
    context,
    summarize: (groupId, since, signal) => intelligence.summarizeWindow(groupId, since, signal),
  });
  const agent = new Agent(llm, tools, gate, audit);

  const mediaKey = deriveKey(config.masterSecret, 'media');
  const download = options.download ?? downloadMedia;
  const fetchMedia: MediaFetcher = async (groupId, messageId) => {
    const ref = gate.mediaRefs(groupId, [messageId])[0];
    if (!ref || (ref.media?.size ?? 0) > MAX_MEDIA_BYTES) return undefined;
    try {
      const descriptor = JSON.parse(decrypt(ref.mediaRef, mediaKey, `${groupId}:${messageId}`).toString('utf8')) as MediaDescriptor;
      const data = await download(descriptor);
      audit.record({ actor: 'user', action: 'media.download', groupId, detail: { messageId, bytes: data.length } });
      return { data, mimetype: ref.media?.mimetype?.split(';')[0] ?? 'application/octet-stream' };
    } catch (err) {
      logger.warn({ err }, 'media download failed');
      audit.record({ actor: 'user', action: 'media.download', groupId, outcome: 'error', detail: { messageId } });
      return undefined;
    }
  };

  return {
    config,
    db,
    logger,
    audit,
    permissions,
    memory,
    gate,
    groups,
    ingest,
    approvals,
    context,
    retention,
    llm,
    tools,
    agent,
    intelligence,
    fetchMedia,
    close() {
      sessionDb.$client.close();
      db.$client.close();
    },
  };
}
