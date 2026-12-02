import { describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

async function loadDataDir() {
  vi.resetModules();
  const module = await import("./data-dir.ts");
  return module.satsloomDataDir;
}

describe("satsloomDataDir", () => {
  it("follows the directory of SATSLOOM_DATA_FILE", async () => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.SATSLOOM_DATA_DIR;
    process.env.SATSLOOM_DATA_FILE = "/app/data/satsloom.json";
    expect((await loadDataDir())()).toBe("/app/data");
  });

  it("prefers an explicit SATSLOOM_DATA_DIR", async () => {
    process.env = { ...ORIGINAL_ENV };
    process.env.SATSLOOM_DATA_DIR = "/var/lib/satsloom";
    process.env.SATSLOOM_DATA_FILE = "/app/data/satsloom.json";
    expect((await loadDataDir())()).toBe("/var/lib/satsloom");
  });

  it("falls back to ./.data when neither is set", async () => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.SATSLOOM_DATA_DIR;
    delete process.env.SATSLOOM_DATA_FILE;
    expect((await loadDataDir())()).toBe(`${process.cwd()}/.data`);
  });
});
