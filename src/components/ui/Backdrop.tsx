import { useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { MATCH_CUT_IN } from '../motionConfig';

// Three halvings at this width look like a 48px blur on a desktop screen.
const WIDTH = 104;

/** Halving a picture and growing it back in steps blurs it in every browser. */
function paintBlurred(canvas: HTMLCanvasElement, picture: HTMLImageElement | ImageBitmap) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  canvas.width = WIDTH;
  canvas.height = Math.max(8, Math.round(WIDTH * picture.height / picture.width));
  ctx.globalCompositeOperation = 'copy';
  ctx.imageSmoothingQuality = 'high';
  let { width: w, height: h } = canvas;
  ctx.drawImage(picture, 0, 0, w, h);
  const resize = (scale: number) => {
    ctx.drawImage(canvas, 0, 0, w, h, 0, 0, w * scale, h * scale);
    w *= scale;
    h *= scale;
  };
  for (let i = 0; i < 3; i++) resize(.5);
  for (let i = 0; i < 3; i++) resize(2);
}

/**
 * The faint blurred picture behind a mockup. It is blurred once, at a tiny size.
 * A CSS blur would be redrawn on every frame of a slide.
 */
export function Backdrop({ picture, settle = false }: { picture: HTMLImageElement | Blob; settle?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [painted, setPainted] = useState(false);
  useLayoutEffect(() => {
    if (!(picture instanceof Blob) && picture.complete) {
      paintBlurred(canvas.current!, picture);
      setPainted(true);
      return;
    }
    let stale = false;
    void (picture instanceof Blob ? createImageBitmap(picture) : picture.decode().then(() => picture)).then(source => {
      if (!stale) {
        paintBlurred(canvas.current!, source);
        setPainted(true);
      }
      if (source instanceof ImageBitmap) source.close();
    }).catch(() => { /* The palette already fills the background. */ });
    return () => { stale = true; };
  }, [picture]);
  return <motion.canvas ref={canvas} aria-hidden className="ui-backdrop"
    initial={{ scale: settle ? 1.18 : 1.1 }} animate={painted && { scale: 1.1 }} transition={MATCH_CUT_IN} />;
}
