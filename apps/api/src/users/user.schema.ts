import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";
import { Role, ROLES } from "@seatlock/shared";

export type UserDocument = HydratedDocument<User>;

@Schema({ timestamps: true, collection: "users" })
export class User {
  @Prop({ type: String, required: true, unique: true, lowercase: true, trim: true })
  email: string;

  @Prop({ type: String, required: true })
  passwordHash: string;

  @Prop({ type: String, required: true, enum: ROLES, default: "student" })
  role: Role;

  /** University student number; absent for registrar/admin accounts. */
  @Prop({ type: String })
  studentId?: string;

  /** Priority tier for the elective lottery (README §9); higher tier wins first. */
  @Prop({ type: Number, default: 0 })
  priorityTier: number;
}

export const UserSchema = SchemaFactory.createForClass(User);
