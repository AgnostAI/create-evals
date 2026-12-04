import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli-args.js";

describe("CLI argument parsing", () => {
  it("consumes the Python executable for voice-replay without global options", () => {
    expect(parseArgs(["voice-replay", "fixture.json", "--python", "/path/to/python"])).toMatchObject({
      _: ["voice-replay", "fixture.json"],
      python: "/path/to/python",
    });
  });

  it("consumes the Python executable when --config precedes voice-replay", () => {
    expect(parseArgs(["--config", "config.json", "voice-replay", "fixture.json", "--python", "/path/to/python"]))
      .toMatchObject({
        _: ["voice-replay", "fixture.json"],
        config: "config.json",
        python: "/path/to/python",
      });
  });

  it("consumes the Python executable when --config follows voice-replay", () => {
    expect(parseArgs(["voice-replay", "fixture.json", "--config", "config.json", "--python", "/path/to/python"]))
      .toMatchObject({
        _: ["voice-replay", "fixture.json"],
        config: "config.json",
        python: "/path/to/python",
      });
  });

  it("preserves the legacy init --python boolean option", () => {
    expect(parseArgs(["init", "--python"])).toMatchObject({ _: ["init"], python: true });
  });
});
