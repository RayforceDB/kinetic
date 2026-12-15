import { useSeen } from "./hooks";

/** A bundled illustration, in two widths. `w` is the larger width. It fades in itself, not through a wrapper, so its multiply blend keeps the page behind it. */
export function Pic({ name, w, ratio = 2 / 3, alt = "", eager = false, className }: { name: string; w: number; ratio?: number; alt?: string; eager?: boolean; className?: string }) {
  const small = w / 2;
  const [ref, seen] = useSeen<HTMLImageElement>("0px 0px -8% 0px");
  const icon = className === "icon";
  return (
    <img
      ref={ref}
      className={`pic ${icon ? "icon" : ""} ${eager ? "hero-img" : `reveal ${seen ? "in" : ""}`}`}
      src={`img/${name}-${w}.webp`}
      srcSet={`img/${name}-${small}.webp ${small}w, img/${name}-${w}.webp ${w}w`}
      sizes={icon ? "120px" : "(max-width: 900px) 100vw, 640px"}
      width={w}
      height={Math.round(w * ratio)}
      alt={alt}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
    />
  );
}
