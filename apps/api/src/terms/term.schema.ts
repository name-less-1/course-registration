import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, Types } from "mongoose";

export type TermDocument = HydratedDocument<Term>;

@Schema({ timestamps: true, collection: "terms" })
export class Term {
  @Prop({ type: String, required: true })
  name: string;

  @Prop({ type: Date, required: true })
  registrationOpensAt: Date;

  @Prop({ type: Date, required: true })
  registrationClosesAt: Date;
}

export const TermSchema = SchemaFactory.createForClass(Term);
export type TermId = Types.ObjectId;
