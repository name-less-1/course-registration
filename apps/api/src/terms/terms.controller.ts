import { Controller, Get } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Term, TermDocument } from "./term.schema";

/** Registration window state, derived from the stored dates rather than trusted from a client. */
export type TermState = "upcoming" | "open" | "closed";

@Controller("terms")
export class TermsController {
  constructor(
    @InjectModel(Term.name) private readonly terms: Model<TermDocument>,
  ) {}

  /**
   * Public: the registration window is public data, and the catalogue needs it to say
   * whether claiming is currently allowed. Sorted newest-first so the UI can take the
   * first open term without knowing the seed.
   */
  @Get()
  async list() {
    const rows = await this.terms
      .find()
      .sort({ registrationClosesAt: -1 })
      .lean();
    const now = Date.now();
    return rows.map((t) => ({
      id: t._id,
      name: t.name,
      registrationOpensAt: t.registrationOpensAt,
      registrationClosesAt: t.registrationClosesAt,
      state: (now < t.registrationOpensAt.getTime()
        ? "upcoming"
        : now > t.registrationClosesAt.getTime()
          ? "closed"
          : "open") as TermState,
    }));
  }
}
