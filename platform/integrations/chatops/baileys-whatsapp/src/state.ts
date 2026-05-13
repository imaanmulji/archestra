import type { PostgresWhatsappStore } from "./postgres-store.js";

type HitlPending = {
  taskId: string;
  approvalId: string;
  replyContext: unknown;
  adapterId: string;
};

type ThinkingKey = {
  id: string;
  remoteJid: string;
  fromMe?: boolean;
  participant?: string;
};

const AGENT_KEY_PREFIX = "wa:agent:";
const HITL_KEY_PREFIX = "wa:hitl:";
const THINKING_KEY_PREFIX = "wa:thinking:";
const AGENT_TTL_SECONDS = 30 * 24 * 60 * 60;
const HITL_TTL_SECONDS = 24 * 60 * 60;
const THINKING_TTL_SECONDS = 24 * 60 * 60;

class BotState {
  private store: PostgresWhatsappStore;

  constructor(store: PostgresWhatsappStore) {
    this.store = store;
  }

  async setAgentForJid(jid: string, agentId: string): Promise<void> {
    await this.store.set(AGENT_KEY_PREFIX + jid, agentId, AGENT_TTL_SECONDS);
  }

  async getAgentForJid(jid: string): Promise<string | null> {
    return this.store.get<string>(AGENT_KEY_PREFIX + jid);
  }

  async setPendingHitl(sentMsgId: string, data: HitlPending): Promise<void> {
    await this.store.set(HITL_KEY_PREFIX + sentMsgId, data, HITL_TTL_SECONDS);
  }

  async getAndDeletePendingHitl(
    reactionKeyId: string,
  ): Promise<HitlPending | null> {
    return this.store.getAndDelete<HitlPending>(
      HITL_KEY_PREFIX + reactionKeyId,
    );
  }

  async pushThinking(jid: string, msgKey: ThinkingKey): Promise<void> {
    await this.store.pushList(
      THINKING_KEY_PREFIX + jid,
      msgKey,
      THINKING_TTL_SECONDS,
    );
  }

  async popThinking(jid: string): Promise<ThinkingKey | null> {
    return this.store.popList<ThinkingKey>(THINKING_KEY_PREFIX + jid);
  }

  async cleanup(): Promise<void> {
    await this.store.close();
  }
}

export { BotState };
export type { HitlPending, ThinkingKey };
