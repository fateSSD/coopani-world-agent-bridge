import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { WorldSection } from 'cortico/world.ts';

export const AGENT_BRIDGE_ID = 'agent-bridge';

/**
 * 工坊传书（agent-bridge）配置段。
 * 对应 config.json 中 worlds['agent-bridge']。
 */
export interface AgentBridgeConfigSection extends WorldSection {
  /** 独立的本地交换目录绝对路径；留空时不启动监听。 */
  bridgeDir: string;
  /** 单篇简报随事件直出的正文字符上限，超出后截断并提示分段读取。 */
  maxInlineChars: number;
  /** 单日入站简报限流上限，超出后归档并推送一条限流提醒。 */
  dailyInboundLimit: number;
  /** 是否允许简报 frontmatter 显式声明 priority: urgent 时升级为 flush 投递。 */
  allowUrgentFlush: boolean;
}

export const AGENT_BRIDGE_DEFAULTS = (): AgentBridgeConfigSection => ({
  enabled: false,
  bridgeDir: '',
  maxInlineChars: 1500,
  dailyInboundLimit: 30,
  allowUrgentFlush: true,
});

/** 生成设置页配置分组；所有属性键必须带完整的 worlds.agent-bridge. 前缀。 */
export function agentBridgeConfigGroups(language?: string): ConfigGroup[] {
  const isZh = !language || language.startsWith('zh');
  return [
    {
      id: `${AGENT_BRIDGE_ID}.main`,
      owner: `world:${AGENT_BRIDGE_ID}`,
      schema: {
        type: 'object',
        title: isZh ? '工坊传书' : 'Agent Bridge',
        properties: {
          [`worlds.${AGENT_BRIDGE_ID}.bridgeDir`]: {
            type: 'string',
            title: isZh ? '交换目录路径' : 'Bridge Directory',
            description: isZh
              ? '填写独立空目录的绝对路径（如 D:\\chloe-bridge），禁止指向 Coopanion 安装目录、dataDir 或工作区。留空时不启用监听。'
              : 'Absolute path to an isolated exchange directory. Must not overlap Coopanion install, dataDir, or workspace directories. Leave empty to pause watching.',
            'x-path': { kind: 'directory' },
            'x-hot': true,
          },
          [`worlds.${AGENT_BRIDGE_ID}.maxInlineChars`]: {
            type: 'integer',
            title: isZh ? '单篇直出字符上限' : 'Max Inline Characters',
            description: isZh
              ? '单篇简报随事件直出的最大字符数（200-8000，默认 1500），超出时截断并提示按需调用读取工具分段阅读。'
              : 'Maximum characters inlined in a single brief event (200-8000, default 1500). Longer briefs are truncated with a prompt to read in pages.',
            minimum: 200,
            maximum: 8000,
            'x-hot': true,
          },
          [`worlds.${AGENT_BRIDGE_ID}.dailyInboundLimit`]: {
            type: 'integer',
            title: isZh ? '单日入站限流上限' : 'Daily Inbound Limit',
            description: isZh
              ? '每天最多直出多少篇入站简报（1-500，默认 30），超出后仍会归档并推一条限流提醒。'
              : 'Maximum inbound briefs delivered inline per day (1-500, default 30). Extra briefs are archived with a single daily warning.',
            minimum: 1,
            maximum: 500,
            'x-hot': true,
          },
          [`worlds.${AGENT_BRIDGE_ID}.allowUrgentFlush`]: {
            type: 'boolean',
            title: isZh ? '允许紧急简报即时投递' : 'Allow Urgent Flush',
            description: isZh
              ? '开启后，当简报 frontmatter 显式声明 priority: urgent 时升级为 flush 立即投递；关闭则统一按 debounce 合批。'
              : 'When enabled, briefs declaring priority: urgent in frontmatter use flush trigger instead of debounce.',
            'x-hot': true,
          },
        },
      },
    },
  ];
}
