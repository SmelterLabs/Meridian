import { useId } from "react";

// Lobe Icons' Gemini color asset, verbatim geometry and gradient stops:
// https://github.com/lobehub/lobe-icons/blob/329f378cbd1a88f45b60cd096b9111ce16f3ea39/packages/static-svg/icons/gemini-color.svg
// Copyright (c) 2023 LobeHub, MIT; full license in modelMarkPaths.ts.
const PATH = "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z";

/** SVG children; useId keeps gradient references separate across worker tiles. */
export function GeminiColorMark() {
  const id = useId();
  return (
    <>
      <path d={PATH} fill="#3186FF" />
      <path d={PATH} fill={`url(#gemini-green-${id})`} />
      <path d={PATH} fill={`url(#gemini-red-${id})`} />
      <path d={PATH} fill={`url(#gemini-yellow-${id})`} />
      <defs>
        <linearGradient gradientUnits="userSpaceOnUse" id={`gemini-green-${id}`} x1="7" x2="11" y1="15.5" y2="12">
          <stop stopColor="#08B962" />
          <stop offset="1" stopColor="#08B962" stopOpacity="0" />
        </linearGradient>
        <linearGradient gradientUnits="userSpaceOnUse" id={`gemini-red-${id}`} x1="8" x2="11.5" y1="5.5" y2="11">
          <stop stopColor="#F94543" />
          <stop offset="1" stopColor="#F94543" stopOpacity="0" />
        </linearGradient>
        <linearGradient gradientUnits="userSpaceOnUse" id={`gemini-yellow-${id}`} x1="3.5" x2="17.5" y1="13.5" y2="12">
          <stop stopColor="#FABC12" />
          <stop offset=".46" stopColor="#FABC12" stopOpacity="0" />
        </linearGradient>
      </defs>
    </>
  );
}
