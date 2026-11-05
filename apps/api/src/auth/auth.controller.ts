import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { Request, Response } from "express";
import { AuthService } from "./auth.service";
import { loginBodySchema, signupBodySchema } from "@seatlock/shared";
import { CurrentUser } from "./current-user.decorator";
import { AuthedUser, JwtAuthGuard } from "./jwt-auth.guard";

const ACCESS_COOKIE = "access_token";
const REFRESH_COOKIE = "refresh_token";

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post("signup")
  async signup(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const dto = signupBodySchema.parse(body);
    return this.respond(await this.auth.signup(dto), res);
  }

  @Post("login")
  async login(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const dto = loginBodySchema.parse(body);
    return this.respond(await this.auth.login(dto), res);
  }

  @Post("refresh")
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies as Record<string, string> | undefined)?.[
      REFRESH_COOKIE
    ];
    if (!token) throw new UnauthorizedException("missing refresh token");
    return this.respond(await this.auth.refresh(token), res);
  }

  @Post("logout")
  logout(@Res({ passthrough: true }) res: Response) {
    const opts = { httpOnly: true, sameSite: "lax" as const, secure: this.secure };
    res.clearCookie(ACCESS_COOKIE, opts);
    res.clearCookie(REFRESH_COOKIE, opts);
    return { ok: true };
  }

  /**
   * The session, for a client that holds only an httpOnly cookie and so cannot read its
   * own token. Guarded: it never reveals more than the caller's own account.
   */
  @Get("me")
  @UseGuards(JwtAuthGuard)
  async me(@CurrentUser() user: AuthedUser) {
    return { user: await this.auth.profile(user.sub) };
  }

  private get secure() {
    return process.env.NODE_ENV === "production";
  }

  private respond(
    result: { accessToken: string; refreshToken: string; user: unknown },
    res: Response,
  ) {
    const base = { httpOnly: true, sameSite: "lax" as const, secure: this.secure };
    res.cookie(ACCESS_COOKIE, result.accessToken, { ...base, path: "/" });
    res.cookie(REFRESH_COOKIE, result.refreshToken, {
      ...base,
      path: "/api/v1/auth",
    });
    return { user: result.user };
  }
}
