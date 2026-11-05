import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Term, TermSchema } from "./term.schema";
import { TermsController } from "./terms.controller";

@Module({
  imports: [MongooseModule.forFeature([{ name: Term.name, schema: TermSchema }])],
  controllers: [TermsController],
})
export class TermsModule {}
