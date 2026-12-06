/** A label that sizes its button to the widest of `all`, so a label swap never
 *  moves the row; the sizers are invisible and out of the accessible name. */
export function SizedLabel<K extends string>({
  label,
  all,
}: {
  label: string;
  all: Readonly<Record<K, string>>;
}) {
  return (
    <span className="grid justify-items-center">
      <span className="col-start-1 row-start-1">{label}</span>
      {[...new Set<string>(Object.values(all))].map((sizer) => (
        <span
          key={sizer}
          aria-hidden
          className="invisible col-start-1 row-start-1"
        >
          {sizer}
        </span>
      ))}
    </span>
  );
}
