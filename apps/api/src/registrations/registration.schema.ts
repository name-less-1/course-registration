import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, SchemaTypes, Types } from "mongoose";
import { REGISTRATION_STATUSES, RegistrationStatus } from "@seatlock/shared";

export type RegistrationDocument = HydratedDocument<Registration>;

// NOTE: the type must be `SchemaTypes.ObjectId`, not `Types.ObjectId`. The latter is the
// BSON class; Mongoose does not recognise it as a schema type and silently falls back to
// Mixed, which disables casting — so `find({ studentId: "<hex>" })` matched nothing and
// GET /registrations/mine returned [] while the rows were plainly in Mongo.
@Schema({ timestamps: true, collection: "registrations" })
export class Registration {
  @Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true })
  studentId: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: "Section", required: true })
  sectionId: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: "Term", required: true })
  termId: Types.ObjectId;

  @Prop({ type: String, required: true, enum: REGISTRATION_STATUSES, default: "active" })
  status: RegistrationStatus;

  /** Present from V1 onward; unique so retries return the stored result. */
  @Prop({ type: String })
  idempotencyKey?: string;
}

export const RegistrationSchema = SchemaFactory.createForClass(Registration);

// One active registration per (student, section); dropped rows don't block re-registration.
RegistrationSchema.index(
  { studentId: 1, sectionId: 1 },
  { unique: true, partialFilterExpression: { status: "active" } },
);

// Idempotency: retries return the same result. Sparse — V0 has no keys.
RegistrationSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true },
);

// Fast occupancy counts / reconcile.
RegistrationSchema.index({ sectionId: 1, status: 1 });
