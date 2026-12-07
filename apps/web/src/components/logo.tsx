/**
 * The mark: an S drawn as a seat row, with the seat you hold at its foot.
 *
 * A padlock would have been the obvious answer to the name and it is the wrong one - this
 * is a registration system, not a security product. So the letter does the work: the stroke
 * is a row of seats seen from above, turning around the aisle that separates the two banks,
 * and the bead at the bottom is the last seat in the row, filled, because it is yours.
 *
 * The accent is the only colour in the mark for the same reason it is the only colour on
 * the page: it means "this one is claimed". Everything else is currentColor, so the mark
 * inherits whatever the surface is doing.
 *
 * One path and one circle: it reads as a letter at 96px and is still a letter at 16px in a
 * browser tab, which no picture of an auditorium survives.
 */
export function Logo({ className = "h-6 w-6" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      focusable="false"
      fill="none"
    >
      {/* Nudged so the drawn shape, not the path's bounding box, is optically centred. */}
      <g transform="translate(0.8 -1.65)">
        <path
          d="M16.5 6.2H9.4a3.4 3.4 0 0 0 0 6.8h5.2a3.4 3.4 0 0 1 0 6.8H7.2"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <circle cx="7.2" cy="19.8" r="2.4" fill="var(--accent)" />
      </g>
    </svg>
  );
}
