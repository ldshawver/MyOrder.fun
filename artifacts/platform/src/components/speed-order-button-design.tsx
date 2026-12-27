import { useState } from "react";
import type { CSSProperties } from "react";
import {
  Apple, BadgeCheck, BottleWine, Boxes, CakeSlice, Camera, Coffee, Cookie, Crown,
  CupSoda, Droplet, Flame, Flower, Gem, Gift, Headphones, Heart, IceCreamCone,
  Leaf, Milk, Moon, Package, Pill, Pizza, Sandwich, Shirt, ShoppingBag, ShoppingBasket,
  Smartphone, Sparkles, Star, Sun, Tag, Truck, Watch, Wrench, Zap,
} from "lucide-react";

export const REGISTER_ICONS = {
  star: Star, heart: Heart, zap: Zap, flame: Flame, sparkles: Sparkles, crown: Crown,
  gift: Gift, tag: Tag, "badge-check": BadgeCheck, "shopping-bag": ShoppingBag,
  "shopping-basket": ShoppingBasket, package: Package, boxes: Boxes, coffee: Coffee,
  "cup-soda": CupSoda, wine: BottleWine, pizza: Pizza, sandwich: Sandwich, cookie: Cookie,
  "cake-slice": CakeSlice, "ice-cream-cone": IceCreamCone, apple: Apple, leaf: Leaf,
  flower: Flower, droplet: Droplet, pill: Pill, bottle: Milk, gem: Gem, shirt: Shirt,
  watch: Watch, headphones: Headphones, smartphone: Smartphone, camera: Camera,
  wrench: Wrench, truck: Truck, sun: Sun, moon: Moon,
} as const;

export type RegisterDesign = {
  color: string | null;
  icon: keyof typeof REGISTER_ICONS | null;
  showThumbnail: boolean;
};

export const DEFAULT_REGISTER_DESIGN: RegisterDesign = { color: null, icon: null, showThumbnail: false };
const DEFAULT_COLOR = "#042f2e";
const COLORS = ["#0f766e", "#1d4ed8", "#7e22ce", "#be185d", "#be123c", "#c2410c", "#eab308", "#15803d", "#334155", "#ffffff"];

// Choose the higher WCAG contrast ratio of pure black or white for arbitrary sRGB colors.
export function registerButtonColors(color: string | null | undefined): CSSProperties | undefined {
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return undefined;
  const linear = (start: number) => {
    const channel = parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  };
  const luminance = .2126 * linear(1) + .7152 * linear(3) + .0722 * linear(5);
  return { backgroundColor: color, color: (luminance + .05) / .05 >= 1.05 / (luminance + .05) ? "#000000" : "#ffffff", borderColor: "currentColor" };
}

// Only show the catalog-supplied image; never accept a custom URL in the design.
export function safeRegisterThumbnail(url: string | null | undefined): string | null {
  if (!url) return null;
  if (url.startsWith("/") && !url.startsWith("//") && !/[\\\s]/.test(url)) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : null;
  } catch { return null; }
}

export function RegisterTileContent({ name, price, imageUrl, design }: {
  name: string; price: number | null; imageUrl?: string | null; design?: RegisterDesign | null;
}) {
  const icon = design?.icon;
  const Icon = icon && Object.hasOwn(REGISTER_ICONS, icon) ? REGISTER_ICONS[icon] : null;
  const thumbnail = design?.showThumbnail ? safeRegisterThumbnail(imageUrl) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return <>
    {(Icon || (thumbnail && thumbnail !== failedUrl)) && <span className="flex items-center gap-2" aria-hidden="true">
      {thumbnail && thumbnail !== failedUrl && <img src={thumbnail} alt="" referrerPolicy="no-referrer"
        loading="lazy" className="h-10 w-10 shrink-0 rounded-md bg-white/10 object-cover"
        onError={() => setFailedUrl(thumbnail)} />}
      {Icon && <Icon className="h-6 w-6 shrink-0" />}
    </span>}
    <span className="break-words">{name}</span>
    <span className="text-sm tabular-nums">{price === null ? "—" : `$${price.toFixed(2)}`}</span>
  </>;
}

export function RegisterDesignEditor({ design, onChange, name, price, imageUrl }: {
  design: RegisterDesign; onChange: (design: RegisterDesign) => void;
  name: string; price: number | null; imageUrl: string | null;
}) {
  const [iconSearch, setIconSearch] = useState("");
  const icons = Object.entries(REGISTER_ICONS).filter(([id]) => id.replaceAll("-", " ").includes(iconSearch.trim().toLowerCase()));
  return <div className="space-y-3 rounded-lg border p-3">
    <h3 className="font-semibold">Button design</h3>
    <p className="text-xs text-muted-foreground">Design stays with this position, including when automatic ranking changes the product. Pin a product to keep its icon and product matched.</p>
    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,14rem)]">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2" aria-label="Button color presets">
          <button type="button" className="min-h-11 rounded-md border px-2 text-sm" aria-pressed={design.color === null}
            onClick={() => onChange({ ...design, color: null })}>Default</button>
          {COLORS.map(color => <button type="button" key={color}
            aria-label={`Button color ${color}`} title={color} aria-pressed={design.color === color}
            className="h-11 w-11 rounded-lg border aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-offset-2"
            style={{ backgroundColor: color }} onClick={() => onChange({ ...design, color })} />)}
        </div>
        <label className="flex min-h-11 items-center gap-3 text-sm font-medium">Custom color
          <input type="color" className="h-11 w-16 cursor-pointer rounded-md border bg-background p-1"
            value={design.color ?? DEFAULT_COLOR} onChange={event => onChange({ ...design, color: event.target.value })} />
          <span className="font-mono text-xs">{design.color ?? "Default"}</span>
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={design.showThumbnail}
            onChange={event => onChange({ ...design, showThumbnail: event.target.checked })} />
          Use catalog product thumbnail
        </label>
        {design.showThumbnail && !safeRegisterThumbnail(imageUrl) && <p role="status" className="text-xs text-muted-foreground">No thumbnail currently available for this product.</p>}
      </div>
      <div>
        <p className="mb-1 text-xs font-medium">Live preview</p>
        <div aria-label="Product button preview" className="flex min-h-24 flex-col justify-between gap-2 rounded-xl border border-teal-600/55 bg-teal-950 p-3 text-left font-semibold text-teal-100"
          style={registerButtonColors(design.color)}>
          <RegisterTileContent name={name} price={price} imageUrl={imageUrl} design={design} />
        </div>
      </div>
    </div>
    <label className="block text-sm font-medium">Find an icon
      <input type="search" maxLength={50} className="mt-1 block min-h-11 w-full rounded-md border bg-background px-3" value={iconSearch} onChange={event => setIconSearch(event.target.value)} placeholder="Search icons, e.g. star, gift" />
    </label>
    <div role="group" aria-label="Button icon" className="flex max-h-40 flex-wrap gap-2 overflow-y-auto rounded-lg border p-2">
      <button type="button" aria-pressed={design.icon === null} className="min-h-11 rounded-md border px-2 text-sm aria-pressed:ring-2 aria-pressed:ring-primary"
        onClick={() => onChange({ ...design, icon: null })}>No icon</button>
      {icons.map(([id, Icon]) => <button type="button" key={id} title={id.replaceAll("-", " ")} aria-label={`Icon: ${id.replaceAll("-", " ")}`}
        aria-pressed={design.icon === id} className="grid h-11 w-11 place-items-center rounded-md border aria-pressed:ring-2 aria-pressed:ring-primary"
        onClick={() => onChange({ ...design, icon: id as RegisterDesign["icon"] })}><Icon aria-hidden="true" className="h-6 w-6" /></button>)}
      {!icons.length && <p className="p-2 text-xs text-muted-foreground">No matching icons.</p>}
    </div>
  </div>;
}
