/** 包入口：默认导出 WorldDefinition，装载器按 cortico.kind === 'world' 认它。 */
import { AGENT_BRIDGE } from './definition.ts';

export default AGENT_BRIDGE;
export { AGENT_BRIDGE };
export { AGENT_BRIDGE_DESCRIBE, AgentBridgeWorld, type AgentBridgeWorldOptions, type NoteMetadata } from './world.ts';
export {
  AGENT_BRIDGE_DEFAULTS,
  AGENT_BRIDGE_ID,
  agentBridgeConfigGroups,
  type AgentBridgeConfigSection,
} from './config.ts';
export { formatOutboxNote, parseBriefDocument, type ParsedBrief } from './frontmatter.ts';
export {
  assertSafeFilename,
  bridgeDirs,
  buildSenderKey,
  hasBinaryBytes,
  isForeignActiveOwner,
  isSupportedTextExt,
  isTempFileName,
  localDateKey,
  localFileStamp,
  localIso,
  localTimeLabel,
  moveFileAtomicWithRetry,
  OWNER_FILE,
  OWNER_LEASE_MS,
  ownerIdForDataDir,
  readOwnerLock,
  releaseOwnerLock,
  renameSyncWithRetry,
  sanitizeTitleSlug,
  suggestDedicatedBridgeDir,
  tryCreateOwnerLockExclusive,
  validateBridgeDir,
  writeOwnerLock,
  type OwnerLockRecord,
} from './bridge-fs.ts';
