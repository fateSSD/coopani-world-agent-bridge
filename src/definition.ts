import type { WorldDefinition } from 'cortico/world.ts';
import { AGENT_BRIDGE_DEFAULTS, AGENT_BRIDGE_ID, type AgentBridgeConfigSection } from './config.ts';
import { AGENT_BRIDGE_DESCRIBE, AgentBridgeWorld } from './world.ts';

export const AGENT_BRIDGE: WorldDefinition<AgentBridgeConfigSection> = {
  id: AGENT_BRIDGE_ID,
  label: '工坊传书',
  defaults: () => structuredClone(AGENT_BRIDGE_DEFAULTS()),
  create: (ctx) => new AgentBridgeWorld({
    cfg: ctx.cfg,
    dataDir: ctx.dataDir,
    botDir: ctx.botDir,
    packageDir: ctx.packageDir,
    repoRoot: ctx.repoRoot,
    botName: ctx.botName,
    persist: ctx.persist,
  }),
  describe: AGENT_BRIDGE_DESCRIBE,
};
