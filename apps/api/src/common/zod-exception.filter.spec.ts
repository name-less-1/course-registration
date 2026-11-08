import { ArgumentsHost, HttpStatus } from "@nestjs/common";
import { z } from "zod";
import { ZodExceptionFilter } from "./zod-exception.filter";

/**
 * The filter's whole job is to keep a client error from being reported as a server error,
 * so the assertion that matters is the status code. The issue path is asserted too because
 * a 400 with an empty message is barely better than a 500.
 */
describe("ZodExceptionFilter", () => {
  function run(schema: z.ZodTypeAny, body: unknown) {
    let status = 0;
    let payload: any;
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({
          status: (code: number) => {
            status = code;
            return { json: (value: unknown) => (payload = value) };
          },
        }),
      }),
    } as unknown as ArgumentsHost;

    try {
      schema.parse(body);
      throw new Error("schema should have rejected this body");
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      new ZodExceptionFilter().catch(error, host);
    }
    return { status, payload };
  }

  it("turns a rejection into 400, not 500", () => {
    const schema = z.object({ sectionId: z.string() });
    const { status } = run(schema, { sectionId: null });
    expect(status).toBe(HttpStatus.BAD_REQUEST);
  });

  it("names the offending field so the caller can fix it", () => {
    const schema = z.object({ sectionId: z.string() });
    const { payload } = run(schema, { sectionId: null });
    expect(payload.message[0]).toMatch(/^sectionId: /);
    expect(payload.issues[0].path).toEqual(["sectionId"]);
  });
});
