import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, Types } from "mongoose";

export type CourseDocument = HydratedDocument<Course>;

@Schema({ timestamps: true, collection: "courses" })
export class Course {
  @Prop({ required: true, unique: true })
  code: string;

  @Prop({ required: true })
  title: string;

  @Prop({ required: true })
  credits: number;

  @Prop({ required: true })
  department: string;
}

export const CourseSchema = SchemaFactory.createForClass(Course);
export type CourseId = Types.ObjectId;
