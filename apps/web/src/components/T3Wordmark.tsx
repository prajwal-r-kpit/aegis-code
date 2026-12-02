import type { SVGProps } from "react";

import { APP_BASE_NAME } from "../branding";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
      <title>{APP_BASE_NAME}</title>
      <path
        d="M32 3 57 13v19c0 14-10 23-25 29C17 55 7 46 7 32V13L32 3Zm0 7L14 17v15c0 10 7 18 18 23 11-5 18-13 18-23V17L32 10Z"
        fill="currentColor"
        fillRule="evenodd"
      />
      <path
        d="m32 17 14 27h-8l-2-5h-8l-2 5h-8l14-27Zm0 12-2 5h4l-2-5Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  );
}
