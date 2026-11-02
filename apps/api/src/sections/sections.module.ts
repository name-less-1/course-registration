import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Section, SectionSchema } from "./section.schema";
import { SectionsController } from "./sections.controller";

@Module({
  imports: [
    MongooseModule.forFeature([{ name: Section.name, schema: SectionSchema }]),
  ],
  controllers: [SectionsController],
})
export class SectionsModule {}
