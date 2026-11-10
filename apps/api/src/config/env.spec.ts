import { validateEnv } from "./env";

/**
 * The env contract is the difference between "the benchmark ran V1" and "the benchmark
 * ran whatever the shell happened to have". These assertions guard that.
 */
describe("validateEnv", () => {
  it("defaults the strategy to the control (v0)", () => {
    expect(validateEnv({}).SEAT_STRATEGY).toBe("v0");
  });

  it("rejects an unknown seat strategy instead of silently falling back", () => {
    expect(() => validateEnv({ SEAT_STRATEGY: "v3" })).toThrow();
  });

  it("treats FAIL_AFTER_REDIS_DECR as a boolean, not a truthy string", () => {
    expect(validateEnv({ FAIL_AFTER_REDIS_DECR: "1" }).FAIL_AFTER_REDIS_DECR).toBe(
      true,
    );
    expect(validateEnv({ FAIL_AFTER_REDIS_DECR: "0" }).FAIL_AFTER_REDIS_DECR).toBe(
      false,
    );
  });

  it("keeps the after-commit chaos point off unless it is armed with 1", () => {
    expect(validateEnv({}).FAIL_AFTER_COMMIT).toBe(false);
    expect(validateEnv({ FAIL_AFTER_COMMIT: "1" }).FAIL_AFTER_COMMIT).toBe(true);
    expect(validateEnv({ FAIL_AFTER_COMMIT: "true" }).FAIL_AFTER_COMMIT).toBe(false);
  });

  it("coerces numeric strings from the shell", () => {
    expect(validateEnv({ PORT: "4000" }).PORT).toBe(4000);
  });
});
