import { useId } from "react";
import { MUSE_MARK_PATH } from "./modelMarkPaths";

// Lobe Icons' Muse color asset, verbatim geometry and gradient stops:
// https://github.com/lobehub/lobe-icons/blob/master/packages/static-svg/icons/muse-color.svg
// Copyright (c) 2023 LobeHub, MIT; full license in modelMarkPaths.ts.

/** SVG children; useId keeps gradient references separate across worker tiles. */
export function MuseColorMark() {
  const id = useId();
  return (
    <>
      <path d={MUSE_MARK_PATH} fill={`url(#muse-blue-${id})`} />
      <defs>
        <linearGradient gradientUnits="userSpaceOnUse" id={`muse-blue-${id}`} x1="31.979" x2="5.981" y1="26.171" y2="-3.014">
          <stop offset=".255" stopColor="#0082FB" />
          <stop offset=".697" stopColor="#0064E0" />
          <stop offset="1" stopColor="#0040DC" />
        </linearGradient>
      </defs>
    </>
  );
}
