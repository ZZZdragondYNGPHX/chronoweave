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
