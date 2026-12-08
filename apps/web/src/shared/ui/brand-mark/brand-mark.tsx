import { useId, type ComponentProps, type CSSProperties } from 'react';
import { cn } from '@/shared/lib';

// The mark from the brand kit (svg/mark-light.svg, svg/mark-dark.svg): one outline, two
// gradients. The chat-bubble centre and the node holes are cut out (evenodd), so the
// background shows through them.
const MARK_PATH =
  'M 294 17 C 314 17 331 33 331 53 C 331 73 315 89 295 89 C 282 90 274 107 282 122 C 299 143 308 163 307 189 C 307 211 300 230 290 245 C 283 254 290 257 298 261 C 313 267 322 282 319 296 C 317 314 301 328 282 328 C 263 328 248 313 246 295 C 245 288 242 284 234 286 C 207 295 180 290 158 281 C 138 274 115 282 97 294 C 90 298 84 292 86 284 L 99 222 C 103 203 100 188 85 181 C 75 176 72 183 61 183 C 41 183 25 167 25 147 C 25 127 41 110 61 110 C 78 110 90 119 95 132 C 100 144 116 142 124 132 C 144 105 172 90 202 90 C 215 90 225 95 239 89 C 252 83 260 74 258 64 C 257 60 257 57 257 53 C 257 33 274 17 294 17 Z M 203 125 C 242 125 273 151 273 188 C 273 225 241 254 203 254 C 190 254 179 250 172 246 C 165 243 145 251 135 255 C 130 257 127 252 131 246 L 143 230 C 146 226 142 222 139 216 C 135 207 133 198 133 188 C 133 153 164 125 203 125 Z M 44.9 146.8 a 16.9 16.9 0 1 0 33.8 0 a 16.9 16.9 0 1 0 -33.8 0 Z M 277.1 53 a 16.9 16.9 0 1 0 33.8 0 a 16.9 16.9 0 1 0 -33.8 0 Z M 265.6 291.5 a 16.9 16.9 0 1 0 33.8 0 a 16.9 16.9 0 1 0 -33.8 0 Z';

const DOT_CENTRES = [171.5, 204, 236.5] as const;

/**
 * The product mark: decorative by default (`aria-hidden`), so the product name next to it stays
 * the accessible name. Light gradient by default, the dark one under a `.dark` ancestor. Each
 * instance owns its gradient ids, so several marks on one page never share a definition.
 * Size it with a class: `size-8` (32 px) unless told otherwise.
 */
function BrandMark({ className, style, ...props }: ComponentProps<'svg'>) {
  const id = useId();
  const lightId = `${id}-light`;
  const darkId = `${id}-dark`;
  const gradients = {
    '--brand-mark-light': `url(#${lightId})`,
    '--brand-mark-dark': `url(#${darkId})`,
    ...style,
  } as CSSProperties;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="8 2 340 340"
      aria-hidden
      focusable="false"
      data-slot="brand-mark"
      className={cn('size-8 shrink-0', className)}
      style={gradients}
      {...props}
    >
      <defs>
        <linearGradient
          id={lightId}
          gradientUnits="userSpaceOnUse"
          x1="45"
          y1="290"
          x2="317"
          y2="28"
        >
          <stop stopColor="#3D159E" />
          <stop offset=".48" stopColor="#713EF0" />
          <stop offset=".76" stopColor="#8B53FA" />
          <stop offset="1" stopColor="#BE9BFF" />
        </linearGradient>
        <linearGradient
          id={darkId}
          gradientUnits="userSpaceOnUse"
          x1="40"
          y1="270"
          x2="310"
          y2="30"
        >
          <stop stopColor="#B29AFF" />
          <stop offset=".5" stopColor="#9878FF" />
          <stop offset="1" stopColor="#E0D3FF" />
        </linearGradient>
      </defs>
      <path
        className="fill-(--brand-mark-light) dark:fill-(--brand-mark-dark)"
        fillRule="evenodd"
        d={MARK_PATH}
      />
      {DOT_CENTRES.map((cx) => (
        <circle key={cx} cx={cx} cy="188" r="9.8" className="fill-[#35109B] dark:fill-[#D9C9FF]" />
      ))}
    </svg>
  );
}

export { BrandMark };
