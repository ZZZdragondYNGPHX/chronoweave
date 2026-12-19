import type { MemoGraphSettings, MemoryProfile } from '../types/settings';

const defaultRatios = { bridgeRatio: 0.30, graphRatio: 0.40, quoteRatio: 0.30 } as const;

export const MEMORY_PROFILE_SPECS = {
  economy: {
    truncation: { keepRecentFloors: 2, maxSentTokens: 8000, alwaysKeepFloor0: true, archiveFloor0AfterInit: true },
    budget: { ...defaultRatios, totalTokens: 1800, bridgeMaxFloors: 4 },
    compaction: { autoChapterEnabled: false },
  },
  balanced: {
    truncation: { keepRecentFloors: 3, maxSentTokens: 12000, alwaysKeepFloor0: true, archiveFloor0AfterInit: true },
    budget: { ...defaultRatios, totalTokens: 3600, bridgeMaxFloors: 6 },
    compaction: { autoChapterEnabled: false },
  },
  epic: {
    truncation: { keepRecentFloors: 4, maxSentTokens: 16000, alwaysKeepFloor0: true, archiveFloor0AfterInit: true },
    budget: { ...defaultRatios, totalTokens: 5200, bridgeMaxFloors: 10 },
    compaction: { autoChapterEnabled: true },
  },
} as const;

export function applyMemoryProfile(prev: MemoGraphSettings, profile: MemoryProfile): MemoGraphSettings {
  const spec = MEMORY_PROFILE_SPECS[profile];
  return {
    ...prev, memoryProfile: profile,
    truncation: { ...prev.truncation, ...spec.truncation },
    budget: { ...prev.budget, totalTokens: spec.budget.totalTokens, bridgeMaxFloors: spec.budget.bridgeMaxFloors },
    compaction: { ...prev.compaction, ...spec.compaction },
  };
}

export const HOT_BRIDGE_FLOORS: Readonly<Record<MemoryProfile, number>> = { economy: 1, balanced: 3, epic: 4 };

export function matchesMemoryProfile(settings: MemoGraphSettings, profile: MemoryProfile): boolean {
  const spec = MEMORY_PROFILE_SPECS[profile];
  return settings.truncation.keepRecentFloors === spec.truncation.keepRecentFloors
    && settings.truncation.maxSentTokens === spec.truncation.maxSentTokens
    && settings.truncation.alwaysKeepFloor0 === spec.truncation.alwaysKeepFloor0
    && settings.truncation.archiveFloor0AfterInit === spec.truncation.archiveFloor0AfterInit
    && settings.budget.totalTokens === spec.budget.totalTokens
    && settings.budget.bridgeMaxFloors === spec.budget.bridgeMaxFloors
    && settings.compaction.autoChapterEnabled === spec.compaction.autoChapterEnabled;
}

export interface ExtractableFloorCandidate {
  floorId: number;
  role: 'user' | 'assistant';
  isHidden?: boolean;
  zone?: string;
}

export function isExtractableFloor(
  candidate: ExtractableFloorCandidate | undefined,
  settings: Pick<MemoGraphSettings, 'trigger' | 'truncation'>,
): boolean {
  if (!candidate || candidate.isHidden || candidate.zone === 'hidden'
    || (candidate.floorId === 0 && !settings.truncation.includeFloor0InGraph)) return false;
  return candidate.role !== 'user' || settings.trigger.extractUserFloors;
}

export function resolvePreviousExtractableFloor(
  floors: ReadonlyArray<ExtractableFloorCandidate | undefined>,
  settings: Pick<MemoGraphSettings, 'trigger' | 'truncation'>,
  beforeFloorId?: number,
): number | null {
  let cutoff = beforeFloorId;
  if (cutoff === undefined) {
    for (let i = floors.length - 1; i >= 0; i--) {
      const item = floors[i];
      if (item && !item.isHidden && item.zone !== 'hidden') {
        cutoff = item.floorId;
        break;
      }
    }
    if (cutoff === undefined) return null;
  }
  for (let i = floors.length - 1; i >= 0; i--) {
    const item = floors[i];
    if (!item || item.floorId >= cutoff) continue;
    if (isExtractableFloor(item, settings)) return item.floorId;
  }
  return null;
}
