import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, Types } from "mongoose";

export type SectionDocument = HydratedDocument<Section>;

@Schema({ _id: false })
export class Schedule {
  @Prop({ type: [String], default: [] })
  days: string[];

  @Prop()
  start?: string;

  @Prop()
  end?: string;

  @Prop()
  room?: string;
}

export const ScheduleSchema = SchemaFactory.createForClass(Schedule);

@Schema({ timestamps: true, collection: "sections" })
export class Section {
  @Prop({ required: true, type: Types.ObjectId, ref: "Course" })
  courseId: Types.ObjectId;

  @Prop({ required: true, type: Types.ObjectId, ref: "Term" })
  termId: Types.ObjectId;

  @Prop({ required: true })
  instructor: string;

  @Prop({ type: ScheduleSchema, default: () => ({}) })
  schedule: Schedule;

  @Prop({ required: true, min: 0 })
  capacity: number;

  /**
   * V0 reads this field and V1/V1b maintain it. From V2 onward the authoritative
   * occupancy is countDocuments(registrations active) — this stays a denormalised cache.
   */
  @Prop({ required: true, default: 0, min: 0 })
  seatsBooked: number;

  /** Marks the 5% hot sections of the seed (README §7.1 80/20 skew). */
  @Prop({ default: false })
  hot: boolean;
}

export const SectionSchema = SchemaFactory.createForClass(Section);

// Catalogue lookups (README §4.2).
SectionSchema.index({ termId: 1, courseId: 1 });
SectionSchema.index({ hot: 1 }, { partialFilterExpression: { hot: true } });
