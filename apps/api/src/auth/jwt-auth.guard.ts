import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Request } from "express";
import { Role, ROLES } from "@seatlock/shared";

export interface AuthedUser {
  sub: string;
  role: Role;
}

type AuthedRequest = Request & { user?: AuthedUser };

/** Server-side JWT check — cookie first (browser), Bearer fallback (k6/curl). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = this.extractToken(req);
    if (!token) throw new UnauthorizedException("missing access token");

    try {
      const payload = await this.jwt.verifyAsync<AuthedUser>(token, {
        secret: this.config.getOrThrow<string>("JWT_ACCESS_SECRET"),
      });
      if (!ROLES.includes(payload.role)) {
        throw new UnauthorizedException("invalid role");
      }
      req.user = payload;
      return true;
    } catch {
      throw new UnauthorizedException("invalid access token");
    }
  }

  private extractToken(req: AuthedRequest): string | undefined {
    const cookie = (req.cookies as Record<string, string> | undefined)
      ?.access_token;
    if (cookie) return cookie;
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) return header.slice(7);
    return undefined;
  }
}
