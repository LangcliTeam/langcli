import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as settingsModule from "../../settings/settings.js";
import {
  firstPartyNameToCanonical,
  getCustomModelConfig,
  parseUserSpecifiedModel,
} from "../model";

describe("firstPartyNameToCanonical", () => {
  test("maps opus-4-6 full name to canonical", () => {
    expect(firstPartyNameToCanonical("claude-opus-4-6-20250514")).toBe(
      "claude-opus-4-6"
    );
  });

  test("maps sonnet-4-6 full name", () => {
    expect(firstPartyNameToCanonical("claude-sonnet-4-6-20250514")).toBe(
      "claude-sonnet-4-6"
    );
  });

  test("maps haiku-4-5", () => {
    expect(firstPartyNameToCanonical("claude-haiku-4-5-20251001")).toBe(
      "claude-haiku-4-5"
    );
  });

  test("maps 3P provider format", () => {
    expect(
      firstPartyNameToCanonical("us.anthropic.claude-opus-4-6-v1:0")
    ).toBe("claude-opus-4-6");
  });

  test("maps claude-3-7-sonnet", () => {
    expect(firstPartyNameToCanonical("claude-3-7-sonnet-20250219")).toBe(
      "claude-3-7-sonnet"
    );
  });

  test("maps claude-3-5-sonnet", () => {
    expect(firstPartyNameToCanonical("claude-3-5-sonnet-20241022")).toBe(
      "claude-3-5-sonnet"
    );
  });

  test("maps claude-3-5-haiku", () => {
    expect(firstPartyNameToCanonical("claude-3-5-haiku-20241022")).toBe(
      "claude-3-5-haiku"
    );
  });

  test("maps claude-3-opus", () => {
    expect(firstPartyNameToCanonical("claude-3-opus-20240229")).toBe(
      "claude-3-opus"
    );
  });

  test("is case insensitive", () => {
    expect(firstPartyNameToCanonical("Claude-Opus-4-6-20250514")).toBe(
      "claude-opus-4-6"
    );
  });

  test("falls back to input for unknown model", () => {
    expect(firstPartyNameToCanonical("unknown-model")).toBe("unknown-model");
  });

  test("differentiates opus-4 vs opus-4-5 vs opus-4-6", () => {
    expect(firstPartyNameToCanonical("claude-opus-4-20240101")).toBe(
      "claude-opus-4"
    );
    expect(firstPartyNameToCanonical("claude-opus-4-5-20240101")).toBe(
      "claude-opus-4-5"
    );
    expect(firstPartyNameToCanonical("claude-opus-4-6-20240101")).toBe(
      "claude-opus-4-6"
    );
  });

  test("maps opus-4-1", () => {
    expect(firstPartyNameToCanonical("claude-opus-4-1-20240101")).toBe(
      "claude-opus-4-1"
    );
  });

  test("maps sonnet-4-5", () => {
    expect(firstPartyNameToCanonical("claude-sonnet-4-5-20240101")).toBe(
      "claude-sonnet-4-5"
    );
  });

  test("maps sonnet-4", () => {
    expect(firstPartyNameToCanonical("claude-sonnet-4-20240101")).toBe(
      "claude-sonnet-4"
    );
  });
});

describe("parseUserSpecifiedModel family aliases", () => {
  test("resolves deepseek, moonshot, and minimax aliases", () => {
    expect(parseUserSpecifiedModel("deepseek")).toBe("deepseek-flash");
    expect(parseUserSpecifiedModel("moonshot")).toBe("kimi-k3.1-pro");
    expect(parseUserSpecifiedModel("minimax")).toBe("minimax-m3");
  });

  test("handles case-insensitivity and [1m] tag", () => {
    expect(parseUserSpecifiedModel("DeepSeek")).toBe("deepseek-flash");
    expect(parseUserSpecifiedModel("moonshot[1m]")).toBe("kimi-k3.1-pro[1m]");
    expect(parseUserSpecifiedModel("MINIMAX[1m]")).toBe("minimax-m3[1m]");
  });
});

describe("getCustomModelConfig", () => {
  let settingsSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    settingsSpy?.mockRestore();
    settingsSpy = undefined;
  });

  test("matches configured ids that include a [1m] suffix", () => {
    const taggedEntry = {
      id: "deepseek-v4.1-flash[1m]",
      name: "deepseek-v4.1-flash[1m] (opencode)",
      envKey: "OPENCODE_API_KEY",
      baseUrl: "https://opencode.ai/zen/go/v1",
    };
    settingsSpy = spyOn(settingsModule, "getSettings_DEPRECATED").mockReturnValue({
      modelProviders: {
        openai: [taggedEntry],
      },
    });

    expect(getCustomModelConfig("custom:deepseek-v4.1-flash[1m]")).toEqual(
      taggedEntry
    );
    expect(getCustomModelConfig("custom:deepseek-v4.1-flash")).toBeUndefined();
  });

  test("falls back to the stripped base id when the entry omits the context suffix", () => {
    const baseEntry = {
      id: "deepseek-v4.1-flash",
      name: "deepseek-v4.1-flash (opencode)",
      envKey: "OPENCODE_API_KEY",
      baseUrl: "https://opencode.ai/zen/go/v1",
    };
    settingsSpy = spyOn(settingsModule, "getSettings_DEPRECATED").mockReturnValue({
      modelProviders: {
        openai: [baseEntry],
      },
    });

    expect(getCustomModelConfig("custom:deepseek-v4.1-flash[1m]")).toEqual(
      baseEntry
    );
    expect(getCustomModelConfig("custom:deepseek-v4.1-flash[2m]")).toEqual(
      baseEntry
    );
  });

  test("prefers an exact tagged match over a stripped base id across providers", () => {
    const baseEntry = {
      id: "deepseek-v4.1-flash",
      name: "base (anthropic)",
      envKey: "ANTHROPIC_KEY",
      baseUrl: "https://anthropic.example",
    };
    const taggedEntry = {
      id: "deepseek-v4.1-flash[1m]",
      name: "tagged (openai)",
      envKey: "OPENCODE_API_KEY",
      baseUrl: "https://opencode.ai/zen/go/v1",
    };
    settingsSpy = spyOn(settingsModule, "getSettings_DEPRECATED").mockReturnValue({
      modelProviders: {
        anthropic: [baseEntry],
        openai: [taggedEntry],
      },
    });

    expect(getCustomModelConfig("custom:deepseek-v4.1-flash[1m]")).toEqual(
      taggedEntry
    );
    expect(getCustomModelConfig("custom:deepseek-v4.1-flash")).toEqual(
      baseEntry
    );
  });

  test("returns undefined for empty custom id or suffix-only id", () => {
    settingsSpy = spyOn(settingsModule, "getSettings_DEPRECATED").mockReturnValue({
      modelProviders: {
        openai: [
          {
            id: "",
            name: "empty",
            envKey: "OPENCODE_API_KEY",
            baseUrl: "https://opencode.ai/zen/go/v1",
          },
        ],
      },
    });

    expect(getCustomModelConfig("custom:")).toBeUndefined();
    expect(getCustomModelConfig("custom:[1m]")).toBeUndefined();
  });
});
