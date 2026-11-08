import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from "@nestjs/common";
import { ZodError } from "zod";

/**
 * A body that fails `registerBodySchema` is the caller's mistake, not ours.
 *
 * Every controller parses its body with `schema.parse(body)`, and an uncaught `ZodError`
 * leaves the request pipeline as an unhandled exception — Nest turns that into a **500**.
 * That is wrong twice over: it tells the caller the server broke and invites a retry that
 * cannot succeed, and it tells the operator to go hunting for a server fault that does not
 * exist. The campaign found this the expensive way: 166 of 200 baseline claims were 500s
 * and the API's own counters reported zero errors, because the throw happened before the
 * service was ever called.
 */
@Catch(ZodError)
export class ZodExceptionFilter implements ExceptionFilter {
  catch(error: ZodError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<{
      status: (code: number) => { json: (body: unknown) => void };
    }>();

    // The path array is what makes a 400 actionable ("sectionId: Expected string") rather
    // than "invalid request"; keep the zod issue codes too, they are stable.
    const issues = error.issues.map((issue) => ({
      path: issue.path,
      code: issue.code,
      message: issue.message,
    }));

    response.status(HttpStatus.BAD_REQUEST).json({
      statusCode: HttpStatus.BAD_REQUEST,
      error: "Bad Request",
      message: issues.map(
        (issue) => `${issue.path.join(".") || "body"}: ${issue.message}`,
      ),
      issues,
    });
  }
}
