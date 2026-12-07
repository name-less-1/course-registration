import { Fragment, memo } from "react";

/**
 * A section's capacity as an actual room.
 *
 * The catalogue used to answer "how full is this" with a number and a strip. A strip is a
 * percentage with a nicer costume; a seating plan answers "how many seats are left, and
 * where" at a glance, because the eye counts a small cluster of bright dots faster than it
 * reads a figure.
 *
 * The dots are illustration, not data. The API counts seats — it does not identify them —
 * so no dot ever carries a number, and the count beside the plan stays authoritative. A
 * nearly full room therefore looks nearly full rather than looking full: rounding can never
 * fill the last bright dot.
 *
 * Shape: two blocks separated by a centre aisle, with a stage line at the front. That is
 * the difference between a lecture hall and a cinema — the rooms in this catalogue are the
 * former, and the geometry is what stops the plan reading as decoration.
 */

type Size = "row" | "hero" | "detail";

const MAX_DOTS: Record<Size, number> = { row: 36, hero: 72, detail: 96 };

export interface PlanGeometry {
  total: number;
  taken: number;
  perRow: number;
  left: number;
  rows: number;
}

/** Pure, so the catalogue can reuse it to label a plan without re-deriving the rule. */
export function planGeometry(available: number, capacity: number, size: Size): PlanGeometry {
  const cap = Math.max(1, capacity);
  const total = Math.max(1, Math.min(MAX_DOTS[size], cap));
  const raw = Math.round(((cap - available) / cap) * total);
  /* Rounding must never draw a full room while the count still says a seat is left. */
  const taken = available > 0 ? Math.min(raw, total - 1) : Math.min(raw, total);
  const perRow = total > 12 ? 12 : total;
  return {
    total,
    taken,
    perRow,
    left: Math.floor(perRow / 2),
    rows: Math.ceil(total / perRow),
  };
}

export const SeatRoom = memo(function SeatRoom({
  available,
  capacity,
  size = "row",
  yours = false,
  flash = false,
  className = "",
}: {
  available: number;
  capacity: number;
  size?: Size;
  /** The seat this student would get, when a claim is still possible. */
  yours?: boolean;
  /** Set for a beat after a claim lands, so the seat that just went reads as a change. */
  flash?: boolean;
  className?: string;
}) {
  const { total, taken, perRow, left } = planGeometry(available, capacity, size);
  const cap = Math.max(1, capacity);
  const dots = Array.from({ length: total }, (_, index) => index);

  return (
    <span
      className={`room room--${size} ${className}`}
      role="img"
      aria-label={`${cap - available} of ${cap} seats taken`}
    >
      {size !== "row" && <span aria-hidden className="room-stage" />}
      {Array.from({ length: Math.ceil(total / perRow) }, (_, row) => (
        <span key={row} className="room-row">
          {dots.slice(row * perRow, (row + 1) * perRow).map((index) => (
            <Fragment key={index}>
              {index % perRow === left && perRow > 3 && (
                <span aria-hidden className="room-aisle" />
              )}
              <span
                className="room-dot"
                data-on={index < taken ? "true" : "false"}
                data-last={flash && index === taken - 1 ? "true" : undefined}
                data-yours={yours && index === taken ? "true" : undefined}
              />
            </Fragment>
          ))}
        </span>
      ))}
    </span>
  );
});
