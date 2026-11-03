import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, SchemaTypes, Types } from "mongoose";

export type SectionDocument = HydratedDocument<Section>;

@Schema({ _id: false })
export class Schedule {
  @Prop({ type: [String], default: [] })
  days: string[];

  @Prop({ type: String })
  start?: string;

  @Prop({ type: String })
  end?: string;

  @Prop({ type: String })
  room?: string;
}

export const ScheduleSchema = SchemaFactory.createForClass(Schedule);

@Schema({ timestamps: true, collection: "sections" })
export class Section {
  // `SchemaTypes.ObjectId`, not `Types.ObjectId` — the latter resolves to Mixed and
  // disables casting. See the note in registration.schema.ts.
  @Prop({ type: SchemaTypes.ObjectId, ref: "Course", required: true })
  courseId: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: "Term", required: true })
  termId: Types.ObjectId;

  @Prop({ type: String, required: true })
  instructor: string;

  @Prop({ type: ScheduleSchema, default: () => ({}) })
  schedule: Schedule;

  @Prop({ type: Number, required: true, min: 0 })
  capacity: number;

  /**
   * V0 reads this field and V1/V1b maintain it. From V2 onward the authoritative
   * occupancy is countDocuments(registrations active) — this stays a denormalised cache.
   */
  @Prop({ type: Number, required: true, default: 0, min: 0 })
  seatsBooked: number;

  /** Marks the 5% hot sections of the seed (PLAN §7.1 80/20 skew). */
  @Prop({ type: Boolean, default: false })
  hot: boolean;
}

export const SectionSchema = SchemaFactory.createForClass(Section);

// Catalogue lookups (PLAN §4.2).
SectionSchema.index({ termId: 1, courseId: 1 });
SectionSchema.index({ hot: 1 }, { partialFilterExpression: { hot: true } });
