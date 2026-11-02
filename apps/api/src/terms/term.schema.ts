import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument, Types } from "mongoose";

export type TermDocument = HydratedDocument<Term>;

@Schema({ timestamps: true, collection: "terms" })
export class Term {
  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  registrationOpensAt: Date;

  @Prop({ required: true })
  registrationClosesAt: Date;
}

export const TermSchema = SchemaFactory.createForClass(Term);
export type TermId = Types.ObjectId;
