import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, Types } from "mongoose";

export type CourseDocument = HydratedDocument<Course>;

@Schema({ timestamps: true, collection: "courses" })
export class Course {
  @Prop({ type: String, required: true, unique: true })
  code: string;

  @Prop({ type: String, required: true })
  title: string;

  @Prop({ type: Number, required: true })
  credits: number;

  @Prop({ type: String, required: true })
  department: string;
}

export const CourseSchema = SchemaFactory.createForClass(Course);
export type CourseId = Types.ObjectId;
