// The width the full-size viewer gives a picture, and the squares behind it.
// jsdom lays out and decodes nothing, so both are asserted as styles; it drops
// a conic gradient, so the squares as their base color and size.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { ImageLightbox, type LightboxImage } from "@/components/image-lightbox";

function Viewer({
  images,
  open = true,
}: {
  images: LightboxImage[];
  open?: boolean;
}) {
  const [index, setIndex] = useState(0);
  return (
    <ImageLightbox
      images={images}
      index={index}
      onIndexChange={setIndex}
      open={open}
      onOpenChange={() => undefined}
    />
  );
}

const svg = (over: Partial<LightboxImage> = {}): LightboxImage => ({
  src: "data:image/svg+xml;base64,PHN2Zy8+",
  alt: "Logo",
  ...over,
});
const shown = (alt = "Logo") => screen.getByAltText<HTMLImageElement>(alt);
/** Stands in the natural size and the width the picture laid out at (none, as
 *  an SVG with only a `viewBox`), then fires `load`. */
function load(w: number, h: number, alt?: string, laidOut = 0) {
  const node = shown(alt);
  Object.defineProperty(node, "offsetWidth", { value: laidOut });
  Object.defineProperty(node, "naturalWidth", { value: w });
  Object.defineProperty(node, "naturalHeight", { value: h });
  fireEvent.load(node);
}
const press = (name: string) =>
  fireEvent.click(screen.getAllByRole("button", { name })[0]);

describe("the full-size viewer's picture", () => {
  it.each([
    ["larger than the window", 4000, 2000],
    ["smaller than the window", 60, 30],
  ])("%s fits by width and height, never upscaled", (_, w, h) => {
    render(<Viewer images={[svg()]} />);
    load(w, h);
    expect(shown().style.width).toBe(`min(${w}px, 96vw, 2 * (92vh - 3rem))`);
  });

  it("fits a portrait by its own ratio", () => {
    render(<Viewer images={[svg()]} />);
    load(300, 1200);
    expect(shown().style.width).toBe("min(300px, 96vw, 0.25 * (92vh - 3rem))");
  });

  it("keeps the browser's own size when it laid out at one", () => {
    render(<Viewer images={[svg()]} />);
    load(25, 10, undefined, 24);
    expect(shown().style.width).toBe("");
    press("Zoom to 100%");
    expect(shown().style.width).toBe("");
  });

  it("keeps its width over a reopen, on the same element or a new one", async () => {
    const images = [svg()];
    const view = render(<Viewer images={images} />);
    load(300, 150);
    const fit = shown().style.width;
    expect(fit).not.toBe("");
    // Reopened while it still fades out: the image never loads again.
    const node = shown();
    view.rerender(<Viewer images={images} open={false} />);
    view.rerender(<Viewer images={images} />);
    expect(shown()).toBe(node);
    expect(shown().style.width).toBe(fit);
    // Closed for good, then reopened: a new image, loading at that width.
    view.rerender(<Viewer images={images} open={false} />);
    await waitFor(() => expect(screen.queryByAltText("Logo")).toBeNull());
    view.rerender(<Viewer images={images} />);
    expect(shown()).not.toBe(node);
    load(300, 150, undefined, 300);
    expect(shown().style.width).toBe(fit);
  });

  it("takes its natural width at 100%, and the fit again after", () => {
    render(<Viewer images={[svg()]} />);
    load(300, 150);
    const fit = shown().style.width;
    press("Zoom to 100%");
    expect(shown().style.width).toBe("300px");
    press("Fit to window");
    expect(shown().style.width).toBe(fit);
  });

  it.each([
    ["is still loading", {}],
    [
      "is still loading over a host's empty size",
      { naturalWidth: 0, naturalHeight: 0 },
    ],
    [
      "is still loading over a host's size",
      { naturalWidth: 400, naturalHeight: 300 },
    ],
  ])("gets no width while it %s", (_, host) => {
    render(<Viewer images={[svg(host)]} />);
    expect(shown().style.width).toBe("");
    press("Zoom to 100%");
    expect(shown().style.width).toBe("");
  });

  it.each([
    [0, 0],
    [0, 150],
    [300, 0],
  ])("gets no width for a size of %d × %d", (w, h) => {
    render(<Viewer images={[svg()]} />);
    load(w, h);
    expect(shown().style.width).toBe("");
  });

  it("is sized by its own measurement, which a host's density-scaled one isn't", () => {
    render(
      <Viewer images={[svg({ naturalWidth: 400, naturalHeight: 300 })]} />,
    );
    load(800, 600);
    expect(shown().style.width).toBe(
      `min(800px, 96vw, ${800 / 600} * (92vh - 3rem))`,
    );
    press("Zoom to 100%");
    expect(shown().style.width).toBe("800px");
  });

  it("gives new bytes in the same place no width until they have loaded", () => {
    const view = render(<Viewer images={[svg()]} />);
    load(300, 150);
    expect(shown().style.width).not.toBe("");
    const src = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    view.rerender(<Viewer images={[svg({ src })]} />);
    expect(shown().getAttribute("src")).toBe(src);
    expect(shown().style.width).toBe("");
    load(60, 30);
    expect(shown().style.width).toBe("min(60px, 96vw, 2 * (92vh - 3rem))");
  });

  const squares = (alt?: string) => {
    const { backgroundColor, backgroundSize } = shown(alt).style;
    return [backgroundColor, backgroundSize];
  };
  it.each([
    ["laid out by itself", 300],
    ["didn't", 0],
  ])(
    "puts squares behind a picture once it has loaded, when it %s",
    (_, laidOut) => {
      render(<Viewer images={[svg(), svg({ alt: "Other" })]} />);
      // Forced colors would drop them.
      expect(shown().classList).toContain("forced-color-adjust-none");
      expect(squares()).toEqual(["", ""]);
      load(300, 150, undefined, laidOut);
      expect(squares()).toEqual(["rgb(107, 107, 107)", "16px 16px"]);
      press("Next image");
      expect(squares("Other")).toEqual(["", ""]);
      load(20, 10, "Other", laidOut);
      expect(squares("Other")).toEqual(["rgb(107, 107, 107)", "16px 16px"]);
    },
  );

  it("never carries one picture's width to the next", () => {
    render(<Viewer images={[svg(), svg({ alt: "Other" })]} />);
    load(300, 150);
    press("Next image");
    expect(shown("Other").style.width).toBe("");
    // Nor the need for one: this picture laid out by itself.
    load(20, 10, "Other", 20);
    expect(shown("Other").style.width).toBe("");
  });
});
