import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import bcrypt from "bcryptjs";
import { User, UserDocument } from "../users/user.schema";
import { JwtService } from "@nestjs/jwt";
import type { SignOptions } from "jsonwebtoken";
import { LoginBody, Role, SignupBody } from "@seatlock/shared";

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

/** The account shape the web client sees. Never contains the password hash. */
export interface AuthUser {
  id: string;
  email: string;
  role: Role;
  studentId?: string;
  priorityTier: number;
}

export interface AuthResult extends AuthTokens {
  user: AuthUser;
}

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private readonly users: Model<UserDocument>,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async signup(dto: SignupBody): Promise<AuthResult> {
    const existing = await this.users.findOne({ email: dto.email }).lean();
    if (existing) throw new ConflictException("email already registered");

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const user = await this.users.create({
      email: dto.email,
      passwordHash,
      role: "student",
      studentId: dto.studentId,
    });
    return this.toAuthResult(user);
  }

  async login(dto: LoginBody): Promise<AuthResult> {
    const user = await this.users.findOne({ email: dto.email });
    if (!user) throw new UnauthorizedException("invalid credentials");
    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) throw new UnauthorizedException("invalid credentials");
    return this.toAuthResult(user);
  }

  async refresh(refreshToken: string): Promise<AuthResult> {    let payload: { sub: string };
    try {
      payload = await this.jwt.verifyAsync(refreshToken, {
        secret: this.config.getOrThrow<string>("JWT_REFRESH_SECRET"),
      });
    } catch {
      throw new UnauthorizedException("invalid refresh token");
    }
    const user = await this.users.findById(payload.sub);
    if (!user) throw new UnauthorizedException("user no longer exists");
    return this.toAuthResult(user);
  }

  /** The caller's own account — what `GET /auth/me` returns. Never includes the hash. */
  async profile(userId: string): Promise<AuthUser> {
    const user = await this.users.findById(userId).lean();
    if (!user) throw new UnauthorizedException("user no longer exists");
    return {
      id: String(user._id),
      email: user.email,
      role: user.role,
      studentId: user.studentId,
      priorityTier: user.priorityTier ?? 0,
    };
  }

  private toAuthResult(user: UserDocument): AuthResult {
    const accessToken = this.jwt.sign(
      { sub: user.id, role: user.role },
      {
        secret: this.config.getOrThrow<string>("JWT_ACCESS_SECRET"),
        expiresIn: this.config.getOrThrow<string>(
          "JWT_ACCESS_TTL",
        ) as SignOptions["expiresIn"],
      },
    );
    const refreshToken = this.jwt.sign(
      { sub: user.id, role: user.role },
      {
        secret: this.config.getOrThrow<string>("JWT_REFRESH_SECRET"),
        expiresIn: this.config.getOrThrow<string>(
          "JWT_REFRESH_TTL",
        ) as SignOptions["expiresIn"],
      },
    );
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        studentId: user.studentId,
        priorityTier: user.priorityTier ?? 0,
      },
    };
  }
}
