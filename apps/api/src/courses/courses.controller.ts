import { Body, Controller, Get, HttpCode, Post } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { createCourseBodySchema } from "@seatlock/shared";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles, RolesGuard } from "../auth/roles.guard";
import { UseGuards } from "@nestjs/common";
import { Course, CourseDocument } from "./course.schema";

@Controller("courses")
export class CoursesController {
  constructor(
    @InjectModel(Course.name)
    private readonly courses: Model<CourseDocument>,
  ) {}

  @Get()
  list() {
    return this.courses.find().sort({ code: 1 }).lean();
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("registrar", "admin")
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const dto = createCourseBodySchema.parse(body);
    const course = await this.courses.create(dto);
    return { id: course.id, code: course.code };
  }
}
