import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import { AuthedUser } from "./jwt-auth.guard";

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthedUser =>
    ctx.switchToHttp().getRequest<{ user: AuthedUser }>().user,
);
