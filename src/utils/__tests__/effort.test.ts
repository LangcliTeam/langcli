import { describe, expect, test, beforeEach, afterEach, afterAll, mock } from "bun:test";

// Mock heavy dependencies to avoid import chain issues.
// bun:test mock.module is process-global, so preserve the real exports and
// restore them in afterAll to avoid breaking sibling test files.
const originalThinking = { ...(await import("src/utils/thinking.js")) };
const originalSettings = { ...(await import("src/utils/settings/settings.js")) };
const originalAuth = { ...(await import("src/utils/auth.js")) };
const originalGrowthbook = { ...(await import("src/services/analytics/growthbook.js")) };
const originalModelSupportOverrides = { ...(await import("src/utils/model/modelSupportOverrides.js")) };

let mockInitialSettings: Record<string, unknown> = {};
mock.module("src/utils/thinking.js", () => ({
  ...originalThinking,
  isUltrathinkEnabled: () => false,
}));
mock.module("src/utils/settings/settings.js", () => ({
  ...originalSettings,
  getInitialSettings: () => mockInitialSettings,
}));
mock.module("src/utils/auth.js", () => ({
  ...originalAuth,
  isProSubscriber: () => false,
  isMaxSubscriber: () => false,
  isTeamSubscriber: () => false,
}));
mock.module("src/services/analytics/growthbook.js", () => ({
  ...originalGrowthbook,
  getFeatureValue_CACHED_MAY_BE_STALE: () => null,
}));
mock.module("src/utils/model/modelSupportOverrides.js", () => ({
  ...originalModelSupportOverrides,
  get3PModelCapabilityOverride: () => undefined,
}));

afterAll(() => {
  mock.module("src/utils/thinking.js", () => originalThinking);
  mock.module("src/utils/settings/settings.js", () => originalSettings);
  mock.module("src/utils/auth.js", () => originalAuth);
  mock.module("src/services/analytics/growthbook.js", () => originalGrowthbook);
  mock.module("src/utils/model/modelSupportOverrides.js", () => originalModelSupportOverrides);
});

const {
  isEffortLevel,
  parseEffortValue,
  isValidNumericEffort,
  convertEffortValueToLevel,
  getEffortLevelDescription,
  getInitialEffortSetting,
  toPersistableEffort,
  resolvePickerEffortPersistence,
  modelSupportsEffort,
  modelSupportsMediumEffort,
  modelSupportsMaxEffort,
  modelSupportsXhighEffort,
  getSupportedEffortLevels,
  clampEffortToSupported,
  resolveAppliedEffort,
  EFFORT_LEVELS,
} = await import("src/utils/effort.js");

// ─── EFFORT_LEVELS constant ────────────────────────────────────────────

describe("EFFORT_LEVELS", () => {
  test("contains the five canonical levels", () => {
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

// ─── isEffortLevel ─────────────────────────────────────────────────────

describe("isEffortLevel", () => {
  test("returns true for 'low'", () => {
    expect(isEffortLevel("low")).toBe(true);
  });

  test("returns true for 'medium'", () => {
    expect(isEffortLevel("medium")).toBe(true);
  });

  test("returns true for 'high'", () => {
    expect(isEffortLevel("high")).toBe(true);
  });

  test("returns true for 'max'", () => {
    expect(isEffortLevel("max")).toBe(true);
  });

  test("returns false for 'invalid'", () => {
    expect(isEffortLevel("invalid")).toBe(false);
  });

  test("returns false for empty string", () => {
    expect(isEffortLevel("")).toBe(false);
  });
});

// ─── parseEffortValue ──────────────────────────────────────────────────

describe("parseEffortValue", () => {
  test("returns undefined for undefined", () => {
    expect(parseEffortValue(undefined)).toBeUndefined();
  });

  test("returns undefined for null", () => {
    expect(parseEffortValue(null)).toBeUndefined();
  });

  test("returns undefined for empty string", () => {
    expect(parseEffortValue("")).toBeUndefined();
  });

  test("returns number for integer input", () => {
    expect(parseEffortValue(42)).toBe(42);
  });

  test("returns string for valid effort level string", () => {
    expect(parseEffortValue("low")).toBe("low");
    expect(parseEffortValue("medium")).toBe("medium");
    expect(parseEffortValue("high")).toBe("high");
    expect(parseEffortValue("max")).toBe("max");
  });

  test("parses numeric string to number", () => {
    expect(parseEffortValue("42")).toBe(42);
  });

  test("returns undefined for invalid string", () => {
    expect(parseEffortValue("invalid")).toBeUndefined();
  });

  test("non-integer number falls through to string parsing (parseInt truncates)", () => {
    // 3.14 fails isValidNumericEffort, then String(3.14) -> "3.14" -> parseInt = 3
    expect(parseEffortValue(3.14)).toBe(3);
  });

  test("handles case-insensitive effort level strings", () => {
    expect(parseEffortValue("LOW")).toBe("low");
    expect(parseEffortValue("HIGH")).toBe("high");
  });
});

// ─── isValidNumericEffort ──────────────────────────────────────────────

describe("isValidNumericEffort", () => {
  test("returns true for integer", () => {
    expect(isValidNumericEffort(50)).toBe(true);
  });

  test("returns true for zero", () => {
    expect(isValidNumericEffort(0)).toBe(true);
  });

  test("returns true for negative integer", () => {
    expect(isValidNumericEffort(-1)).toBe(true);
  });

  test("returns false for float", () => {
    expect(isValidNumericEffort(3.14)).toBe(false);
  });

  test("returns false for NaN", () => {
    expect(isValidNumericEffort(NaN)).toBe(false);
  });

  test("returns false for Infinity", () => {
    expect(isValidNumericEffort(Infinity)).toBe(false);
  });
});

// ─── convertEffortValueToLevel ─────────────────────────────────────────

describe("convertEffortValueToLevel", () => {
  test("returns valid effort level string as-is", () => {
    expect(convertEffortValueToLevel("low")).toBe("low");
    expect(convertEffortValueToLevel("medium")).toBe("medium");
    expect(convertEffortValueToLevel("high")).toBe("high");
    expect(convertEffortValueToLevel("max")).toBe("max");
  });

  test("returns 'high' for unknown string", () => {
    expect(convertEffortValueToLevel("unknown" as any)).toBe("high");
  });

  test("non-ant numeric value returns 'high'", () => {
    const saved = process.env.USER_TYPE;
    delete process.env.USER_TYPE;

    expect(convertEffortValueToLevel(50)).toBe("high");
    expect(convertEffortValueToLevel(100)).toBe("high");

    process.env.USER_TYPE = saved;
  });

  describe("ant numeric mapping", () => {
    let savedUserType: string | undefined;

    beforeEach(() => {
      savedUserType = process.env.USER_TYPE;
      process.env.USER_TYPE = "ant";
    });

    afterEach(() => {
      if (savedUserType === undefined) {
        delete process.env.USER_TYPE;
      } else {
        process.env.USER_TYPE = savedUserType;
      }
    });

    test("value <= 50 maps to 'low'", () => {
      expect(convertEffortValueToLevel(50)).toBe("low");
      expect(convertEffortValueToLevel(0)).toBe("low");
      expect(convertEffortValueToLevel(-10)).toBe("low");
    });

    test("value 51-85 maps to 'medium'", () => {
      expect(convertEffortValueToLevel(51)).toBe("medium");
      expect(convertEffortValueToLevel(85)).toBe("medium");
    });

    test("value 86-100 maps to 'high'", () => {
      expect(convertEffortValueToLevel(86)).toBe("high");
      expect(convertEffortValueToLevel(100)).toBe("high");
    });

    test("value > 100 maps to 'max'", () => {
      expect(convertEffortValueToLevel(101)).toBe("max");
      expect(convertEffortValueToLevel(200)).toBe("max");
    });
  });
});

// ─── getEffortLevelDescription ─────────────────────────────────────────

describe("getEffortLevelDescription", () => {
  test("returns description for 'low'", () => {
    const desc = getEffortLevelDescription("low");
    expect(desc).toContain("Quick");
  });

  test("returns description for 'medium'", () => {
    const desc = getEffortLevelDescription("medium");
    expect(desc).toContain("Balanced");
  });

  test("returns description for 'high'", () => {
    const desc = getEffortLevelDescription("high");
    expect(desc).toContain("Comprehensive");
  });

  test("returns description for 'max'", () => {
    const desc = getEffortLevelDescription("max");
    expect(desc).toContain("Maximum");
  });
});

// ─── toPersistableEffort ───────────────────────────────────────────────

describe("toPersistableEffort", () => {
  let savedUserType: string | undefined;

  beforeEach(() => {
    savedUserType = process.env.USER_TYPE;
    delete process.env.USER_TYPE;
  });

  afterEach(() => {
    if (savedUserType === undefined) {
      delete process.env.USER_TYPE;
    } else {
      process.env.USER_TYPE = savedUserType;
    }
  });

  test("persists string levels including max for external builds", () => {
    expect(toPersistableEffort("low")).toBe("low");
    expect(toPersistableEffort("medium")).toBe("medium");
    expect(toPersistableEffort("high")).toBe("high");
    expect(toPersistableEffort("xhigh")).toBe("xhigh");
    expect(toPersistableEffort("max")).toBe("max");
  });

  test("persists max for ant builds", () => {
    process.env.USER_TYPE = "ant";
    expect(toPersistableEffort("max")).toBe("max");
  });

  test("does not persist numeric or undefined values", () => {
    expect(toPersistableEffort(90)).toBeUndefined();
    expect(toPersistableEffort(undefined)).toBeUndefined();
  });
});

// ─── getInitialEffortSetting ───────────────────────────────────────────

describe("getInitialEffortSetting", () => {
  afterEach(() => {
    mockInitialSettings = {};
  });

  test("restores persisted max effort", () => {
    mockInitialSettings = { effortLevel: "max" };
    expect(getInitialEffortSetting()).toBe("max");
  });

  test("returns undefined when no effort is persisted", () => {
    expect(getInitialEffortSetting()).toBeUndefined();
  });
});

// ─── resolvePickerEffortPersistence ────────────────────────────────────

describe("resolvePickerEffortPersistence", () => {
  test("returns undefined when picked matches model default and no prior persistence", () => {
    const result = resolvePickerEffortPersistence("high", "high", undefined, false);
    expect(result).toBeUndefined();
  });

  test("returns picked when it differs from model default", () => {
    const result = resolvePickerEffortPersistence("low", "high", undefined, false);
    expect(result).toBe("low");
  });

  test("returns picked when priorPersisted is set (even if same as default)", () => {
    const result = resolvePickerEffortPersistence("high", "high", "high", false);
    expect(result).toBe("high");
  });

  test("returns picked when toggledInPicker is true (even if same as default)", () => {
    const result = resolvePickerEffortPersistence("high", "high", undefined, true);
    expect(result).toBe("high");
  });

  test("returns undefined picked value when no explicit and matches default", () => {
    const result = resolvePickerEffortPersistence(undefined, "high" as any, undefined, false);
    expect(result).toBeUndefined();
  });
});

// ─── kimi-k3.1-pro effort support ──────────────────────────────────────

describe("kimi-k3.1-pro effort support", () => {
  const savedModelType = process.env.CLAUDE_CODE_USE_OPENAI;

  afterEach(() => {
    if (savedModelType === undefined) {
      delete process.env.CLAUDE_CODE_USE_OPENAI;
    } else {
      process.env.CLAUDE_CODE_USE_OPENAI = savedModelType;
    }
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  });

  test("modelSupportsEffort returns true even when provider is openai", () => {
    process.env.CLAUDE_CODE_USE_OPENAI = "1";
    expect(modelSupportsEffort("kimi-k3.1-pro")).toBe(true);
    expect(modelSupportsEffort("custom:kimi-k3.1-pro")).toBe(true);
  });

  test("supports max effort and not xhigh effort", () => {
    expect(modelSupportsMaxEffort("kimi-k3.1-pro")).toBe(true);
    expect(modelSupportsXhighEffort("kimi-k3.1-pro")).toBe(false);
  });

  test("resolveAppliedEffort keeps low/high/max and downgrades medium/xhigh to high", () => {
    expect(resolveAppliedEffort("kimi-k3.1-pro", "low")).toBe("low");
    expect(resolveAppliedEffort("kimi-k3.1-pro", "medium")).toBe("high");
    expect(resolveAppliedEffort("kimi-k3.1-pro", "high")).toBe("high");
    expect(resolveAppliedEffort("kimi-k3.1-pro", "xhigh")).toBe("high");
    expect(resolveAppliedEffort("kimi-k3.1-pro", "max")).toBe("max");
  });
});

// ─── Dynamic per-model effort levels ────────────────────────────────────

describe("getSupportedEffortLevels and clampEffortToSupported", () => {
  test("returns exact supported levels for all 6 Orchestrator models", () => {
    expect(getSupportedEffortLevels("claude-opus-5-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(getSupportedEffortLevels("gpt-6.3-astra")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(getSupportedEffortLevels("kimi-k3.1-pro")).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(getSupportedEffortLevels("deepseek-flash")).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(getSupportedEffortLevels("glm-5.3-flash")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(getSupportedEffortLevels("glm-5.3")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  test("modelSupportsMediumEffort is false for deepseek-flash and kimi-k3.1-pro", () => {
    expect(modelSupportsMediumEffort("deepseek-flash")).toBe(false);
    expect(modelSupportsMediumEffort("kimi-k3.1-pro")).toBe(false);
    expect(modelSupportsMediumEffort("glm-5.3")).toBe(true);
    expect(resolveAppliedEffort("deepseek-flash", "medium")).toBe("high");
    expect(resolveAppliedEffort("deepseek-flash", "xhigh")).toBe("high");
    expect(resolveAppliedEffort("deepseek-flash", "max")).toBe("max");
  });

  test("clampEffortToSupported preserves supported levels and clamps unsupported ones to high", () => {
    expect(clampEffortToSupported("claude-opus-5-5", "xhigh")).toBe("xhigh");
    expect(clampEffortToSupported("glm-5.3-flash", "xhigh")).toBe("xhigh");
    expect(clampEffortToSupported("kimi-k3.1-pro", "xhigh")).toBe("high");
    expect(clampEffortToSupported("deepseek-flash", "medium")).toBe("high");
    expect(clampEffortToSupported("deepseek-flash", "max")).toBe("max");
  });

  test("modelSupportsEffort returns false for orchestrator sentinel even with ALWAYS_ENABLE_EFFORT", () => {
    const saved = process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT;
    process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = "1";
    try {
      expect(modelSupportsEffort("orchestrator")).toBe(false);
      expect(modelSupportsEffort(" Orchestrator ")).toBe(false);
      expect(getSupportedEffortLevels("orchestrator")).toEqual([]);
    } finally {
      if (saved === undefined) {
        delete process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT;
      } else {
        process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = saved;
      }
    }
  });

  test("modelSupportsThinking returns true for claude-opus-5-5 even when CLAUDE_CODE_USE_OPENAI=1", () => {
    const saved = process.env.CLAUDE_CODE_USE_OPENAI;
    process.env.CLAUDE_CODE_USE_OPENAI = "1";
    try {
      expect(originalThinking.modelSupportsThinking("claude-opus-5-5")).toBe(true);
    } finally {
      if (saved === undefined) {
        delete process.env.CLAUDE_CODE_USE_OPENAI;
      } else {
        process.env.CLAUDE_CODE_USE_OPENAI = saved;
      }
    }
  });
});
